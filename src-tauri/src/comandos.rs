// Comandos de Tauri que necesitan una transacción real contra la base
// compartida (Turso/libSQL, ver src/db.rs). Reciben todos los datos de una
// sola vez y hacen todo el trabajo dentro de una única transacción de
// libsql — si algo falla a mitad de camino, se hace rollback de todo.

use serde::{Deserialize, Serialize};
use tauri::Manager;
use uuid::Uuid;

use crate::db::{self, EstadoBaseDatos};
use crate::fecha::ahora_venezuela;

async fn conexion(app: &tauri::AppHandle) -> Result<libsql::Connection, String> {
    let estado = app.state::<EstadoBaseDatos>();
    db::obtener_conexion(&estado).await
}

/// Chequeo de conectividad real (no solo si Turso está configurado) —
/// usado por los 3 comandos críticos de caja para decidir si trabajan
/// contra la conexión remota o encolan en la caché local (ver
/// src-tauri/src/offline.rs).
async fn en_linea(app: &tauri::AppHandle) -> bool {
    let estado = app.state::<EstadoBaseDatos>();
    db::esta_en_linea(&estado).await
}

/// Descuenta `cantidad` de los lotes más viejos con stock de un producto
/// (FIFO — primero entra, primero sale) — solo para llevar el rastro de
/// cuánto queda de cada compra (usado por la elegibilidad de editar/borrar
/// facturas y por el desglose). Ya NO toca `productos.costo_actual_usd`: el
/// precio de venta vigente ahora solo cambia al comprar (promedio ponderado
/// confirmado, ver `insertar_items_factura_interna`) o al revertir una
/// compra — nunca automáticamente porque un lote se agotó vendiendo.
///
/// Si la cantidad pedida supera lo que queda en lotes (sobreventa), se
/// permite igual — mismo criterio tolerante que ya tenía el sistema antes
/// de los lotes (la UI ya avisa "stock bajo" antes de llegar acá).
///
/// Devuelve el costo USD total de lo consumido (suma de cada porción por
/// el costo de SU lote) — lo usa `desglosar_producto_interna` para saber a
/// qué costo real se está partiendo el paquete, en vez de asumir el costo
/// "actual" del producto (que puede no ser el del lote que se está
/// vendiendo si hay varios lotes en cola).
async fn consumir_stock_fifo(
    tx: &libsql::Transaction,
    producto_id: &str,
    cantidad: f64,
) -> Result<f64, String> {
    let mut restante = cantidad;
    let mut costo_total = 0.0;
    while restante > 0.0001 {
        let fila = tx
            .query(
                "SELECT id, cantidad_restante, costo_unitario_usd FROM lotes_producto
                 WHERE producto_id = ?1 AND cantidad_restante > 0
                 ORDER BY creado_at ASC, rowid ASC LIMIT 1",
                libsql::params![producto_id.to_string()],
            )
            .await
            .map_err(|e| e.to_string())?
            .next()
            .await
            .map_err(|e| e.to_string())?;
        let Some(fila) = fila else { break };
        let lote_id: String = fila.get(0).map_err(|e| e.to_string())?;
        let disponible: f64 = fila.get(1).map_err(|e| e.to_string())?;
        let costo_lote: f64 = fila.get(2).map_err(|e| e.to_string())?;
        let consumido = restante.min(disponible);

        tx.execute(
            "UPDATE lotes_producto SET cantidad_restante = cantidad_restante - ?1 WHERE id = ?2",
            libsql::params![consumido, lote_id],
        )
        .await
        .map_err(|e| e.to_string())?;

        costo_total += consumido * costo_lote;
        restante -= consumido;
    }

    Ok(costo_total)
}

/// Recalcula `productos.costo_actual_usd` como el promedio ponderado de los
/// lotes que quedan con stock — solo se usa al revertir una factura de
/// compra (`revertir_factura_compra_interna`), para que el costo vigente
/// vuelva a reflejar lo que realmente queda tras deshacer esa compra en
/// concreto. Si no queda ningún lote con stock, se deja el costo como
/// estaba (no hay con qué recalcularlo). No toca margen_porcentaje ni
/// precio_venta_bs — promediarlos también no vale la complejidad para este
/// caso de borde (revertir solo se permite si la factura no vendió nada
/// todavía, así que el precio de venta al público no llegó a usarse con
/// datos de esa compra).
async fn actualizar_costo_vigente(tx: &libsql::Transaction, producto_id: &str) -> Result<(), String> {
    let fila = tx
        .query(
            "SELECT SUM(cantidad_restante * costo_unitario_usd), SUM(cantidad_restante)
             FROM lotes_producto WHERE producto_id = ?1 AND cantidad_restante > 0",
            libsql::params![producto_id.to_string()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;

    if let Some(fila) = fila {
        let suma_costo: Option<f64> = fila.get(0).map_err(|e| e.to_string())?;
        let suma_cantidad: Option<f64> = fila.get(1).map_err(|e| e.to_string())?;
        if let (Some(costo), Some(cantidad)) = (suma_costo, suma_cantidad) {
            if cantidad > 0.0001 {
                tx.execute(
                    "UPDATE productos SET costo_actual_usd = ?1 WHERE id = ?2",
                    libsql::params![costo / cantidad, producto_id.to_string()],
                )
                .await
                .map_err(|e| e.to_string())?;
            }
        }
    }

    Ok(())
}

/// Crea un lote nuevo para stock que entra sin pasar por una factura de
/// compra (alta manual, corrección de conteo) — usa el costo/margen
/// ACTUAL del producto, ya que ese flujo no captura un costo nuevo.
async fn crear_lote_con_costo_actual(
    tx: &libsql::Transaction,
    producto_id: &str,
    cantidad: f64,
) -> Result<(), String> {
    let fila = tx
        .query(
            "SELECT costo_actual_usd, margen_porcentaje FROM productos WHERE id = ?1",
            libsql::params![producto_id.to_string()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "El producto no existe.".to_string())?;
    let costo: f64 = fila.get(0).map_err(|e| e.to_string())?;
    let margen: Option<f64> = fila.get(1).map_err(|e| e.to_string())?;

    tx.execute(
        "INSERT INTO lotes_producto (id, producto_id, costo_unitario_usd, margen_porcentaje, cantidad_inicial, cantidad_restante, factura_compra_id)
         VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?4, NULL)",
        libsql::params![producto_id.to_string(), costo, margen.unwrap_or(0.0), cantidad],
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(())
}

/// Dispatcher usado por la tarea de sincronización de offline.rs para
/// reproducir un comando pendiente de la cola contra la conexión remota,
/// reutilizando exactamente la misma lógica de negocio (`..._interna`)
/// que corre cuando el comando se ejecuta en línea la primera vez.
pub async fn ejecutar_desde_cola(
    conn: &libsql::Connection,
    comando: &str,
    payload_json: &str,
) -> Result<(), String> {
    match comando {
        "confirmar_venta" => {
            let input: ConfirmarVentaInput =
                serde_json::from_str(payload_json).map_err(|e| e.to_string())?;
            confirmar_venta_interna(conn, &input).await?;
        }
        "ajustar_stock" => {
            let input: AjustarStockInput =
                serde_json::from_str(payload_json).map_err(|e| e.to_string())?;
            ajustar_stock_interna(conn, &input).await?;
        }
        "registrar_consumo_interno" => {
            let input: ConsumoInternoInput =
                serde_json::from_str(payload_json).map_err(|e| e.to_string())?;
            registrar_consumo_interno_interna(conn, &input).await?;
        }
        "desglosar_producto" => {
            let input: DesglosarProductoInput =
                serde_json::from_str(payload_json).map_err(|e| e.to_string())?;
            desglosar_producto_interna(conn, &input).await?;
        }
        otro => return Err(format!("Comando desconocido en la cola: {otro}")),
    }
    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ItemVentaInput {
    pub producto_id: String,
    pub cantidad: f64,
    pub precio_unit_bs: f64,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct PagoVentaInput {
    pub metodo: String,
    pub monto_bs: f64,
    pub referencia: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ConfirmarVentaInput {
    pub id: String,
    pub fecha_hora: String,
    pub cliente_nombre: Option<String>,
    pub cliente_cedula: Option<String>,
    pub cliente_direccion: Option<String>,
    pub vendedor_id: Option<String>,
    pub vendedor_nombre: Option<String>,
    pub tasa_cambio_dia: f64,
    pub subtotal_bs: f64,
    pub iva_bs: f64,
    pub total_bs: f64,
    pub estado: String,
    pub monto_pendiente_usd: Option<f64>,
    /// "TIENDA" (default, caja física) o "DELIVERY" (venta importada de un
    /// pedido entregado de la app de delivery — ver delivery.rs). El
    /// frontend de Venta.tsx no manda este campo (serde lo completa con el
    /// default de abajo), solo lo usa la importación automática.
    #[serde(default = "canal_tienda")]
    pub canal: String,
    /// Id del Order de la delivery-app cuando canal = "DELIVERY", para
    /// trazabilidad — no se usa para nada más (la dedupe real pasa por
    /// Order.importadoPos del lado de la delivery-app).
    #[serde(default)]
    pub pedido_delivery_id: Option<String>,
    /// Quién entregó esta venta cuando canal = "DELIVERY" (ver tabla
    /// repartidores) — para calcular su comisión ($0.10/producto, ver
    /// Cuentas → Comisiones de delivery). Las importadas desde la app
    /// llegan sin esto (la app todavía no lo captura); se asigna después
    /// desde Facturas.
    #[serde(default)]
    pub repartidor_id: Option<String>,
    pub items: Vec<ItemVentaInput>,
    pub pagos: Vec<PagoVentaInput>,
}

pub fn canal_tienda() -> String {
    "TIENDA".to_string()
}

#[derive(Debug, Serialize)]
pub struct ConfirmarVentaOutput {
    numero_ticket: String,
    /// true si se guardó en la cola local por falta de conexión — el
    /// número de ticket es provisional (prefijo "PEND-") hasta que se
    /// sincronice sola con Turso.
    sin_conexion: bool,
}

/// Guarda una venta completa (cabecera + items + pagos + descuento de
/// stock + movimiento de inventario + consumo del próximo N° de ticket)
/// en una sola transacción atómica. El número de ticket se calcula acá
/// adentro (no lo manda el frontend) para que quede consistente con el
/// contador incluso si dos ventas se confirman muy seguidas. Funciona
/// igual contra la conexión remota o contra la caché local — la usan
/// tanto el comando público como el reintento offline (ver
/// ejecutar_desde_cola).
pub(crate) async fn confirmar_venta_interna(
    conn: &libsql::Connection,
    input: &ConfirmarVentaInput,
) -> Result<ConfirmarVentaOutput, String> {
    // Idempotencia: si ya existe una venta con este id, no se inserta de
    // nuevo — se devuelve el ticket que ya quedó guardado. Cubre el caso
    // de una conexión que se corta justo después de que el guardado
    // terminó del lado del servidor pero antes de que la respuesta
    // llegara a la caja: la caja ve un error en rojo y el cajero
    // reintenta, pero el frontend reutiliza el id del ticket abierto en
    // cada reintento (ver activo.id en Venta.tsx), así que acá se detecta
    // que esa venta específica ya se guardó en vez de triplicarla.
    let ya_existe = conn
        .query("SELECT numero_ticket FROM ventas WHERE id = ?1", libsql::params![input.id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if let Some(fila) = ya_existe {
        let numero_ticket: String = fila.get(0).map_err(|e| e.to_string())?;
        return Ok(ConfirmarVentaOutput { numero_ticket, sin_conexion: false });
    }

    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let fila = tx
        .query("SELECT prefijo_caja, proximo_numero_ticket FROM config WHERE id = 1", ())
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "No se encontró la configuración.".to_string())?;
    let prefijo: String = fila.get(0).map_err(|e| e.to_string())?;
    let numero_config: i64 = fila.get(1).map_err(|e| e.to_string())?;
    drop(fila);

    // El contador de config puede haber quedado atrasado. Para no repetir
    // nunca un número ya usado, se toma el mayor entre el contador y el
    // máximo ya existente en "ventas" con ese mismo prefijo.
    let mut filas_max = tx
        .query(
            "SELECT MAX(CAST(SUBSTR(numero_ticket, LENGTH(?1) + 2) AS INTEGER))
             FROM ventas WHERE numero_ticket LIKE ?1 || '-%'",
            libsql::params![prefijo.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    let max_existente: Option<i64> = match filas_max.next().await.map_err(|e| e.to_string())? {
        Some(f) => f.get(0).map_err(|e| e.to_string())?,
        None => None,
    };

    let numero = numero_config.max(max_existente.unwrap_or(0) + 1);
    let numero_ticket = format!("{prefijo}-{numero:06}");

    tx.execute(
        "INSERT INTO ventas (id, numero_ticket, fecha_hora, cliente_nombre, cliente_cedula, cliente_direccion, vendedor_id, vendedor_nombre, tasa_cambio_dia, subtotal_bs, iva_bs, total_bs, estado, monto_pendiente_usd, canal, pedido_delivery_id, repartidor_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
        libsql::params![
            input.id.clone(),
            numero_ticket.clone(),
            input.fecha_hora.clone(),
            input.cliente_nombre.clone(),
            input.cliente_cedula.clone(),
            input.cliente_direccion.clone(),
            input.vendedor_id.clone(),
            input.vendedor_nombre.clone(),
            input.tasa_cambio_dia,
            input.subtotal_bs,
            input.iva_bs,
            input.total_bs,
            input.estado.clone(),
            input.monto_pendiente_usd,
            input.canal.clone(),
            input.pedido_delivery_id.clone(),
            input.repartidor_id.clone(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    for item in &input.items {
        if item.cantidad <= 0.0 {
            return Err("Una línea del carrito tiene cantidad inválida.".to_string());
        }
        let subtotal_linea = item.precio_unit_bs * item.cantidad;

        // Se vende igual aunque no haya stock suficiente (no vale la pena
        // trabar el cobro ni darle al cajero la excusa de "vendí otra cosa
        // porque no me dejó") - pero la línea queda marcada para que un
        // admin la revise y corrija el inventario real. stock_actual NUNCA
        // baja de 0 (ver el MAX() de abajo): dejarlo negativo como "señal"
        // descuadraría la próxima factura de compra que reciba mercancía de
        // verdad, así que la diferencia real (cuánto se vendió de más)
        // queda documentada acá, en stock_disponible_al_vender, no en el
        // número de stock.
        let fila_producto = tx
            .query("SELECT stock_actual, ignora_stock FROM productos WHERE id = ?1", libsql::params![item.producto_id.clone()])
            .await
            .map_err(|e| e.to_string())?
            .next()
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Un producto del carrito ya no existe.".to_string())?;
        let stock_antes: f64 = fila_producto.get(0).map_err(|e| e.to_string())?;
        let ignora_stock: i64 = fila_producto.get(1).map_err(|e| e.to_string())?;
        // Productos que no son inventario real (ej. "DELIVERY", un cargo de
        // servicio, siempre en stock 0 a propósito) nunca quedan marcados
        // como "stock por revisar" - ver migración 0030.
        let stock_insuficiente = ignora_stock == 0 && item.cantidad > stock_antes;
        let stock_disponible_al_vender: Option<f64> = stock_insuficiente.then_some(stock_antes);

        tx.execute(
            "INSERT INTO venta_items (id, venta_id, producto_id, cantidad, precio_unit_bs, subtotal_bs, stock_insuficiente, stock_disponible_al_vender)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            libsql::params![
                input.id.clone(),
                item.producto_id.clone(),
                item.cantidad,
                item.precio_unit_bs,
                subtotal_linea,
                stock_insuficiente as i64,
                stock_disponible_al_vender,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        // Vender/consumir hasta agotar el stock ya no desactiva el producto
        // solo — se puede seguir buscando y vendiendo aunque quede en 0. Un
        // producto solo se desactiva a mano, desde Inventario.
        tx.execute(
            "UPDATE productos SET stock_actual = MAX(0, stock_actual - ?1) WHERE id = ?2",
            libsql::params![item.cantidad, item.producto_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;

        consumir_stock_fifo(&tx, &item.producto_id, item.cantidad).await?;

        tx.execute(
            "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
             VALUES (lower(hex(randomblob(16))), ?1, 'SALIDA', ?2, 'Venta en caja', ?3, ?4)",
            libsql::params![item.producto_id.clone(), item.cantidad, input.id.clone(), input.fecha_hora.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    for pago in &input.pagos {
        tx.execute(
            "INSERT INTO pagos (id, venta_id, metodo, monto_bs, referencia)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4)",
            libsql::params![input.id.clone(), pago.metodo.clone(), pago.monto_bs, pago.referencia.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    tx.execute(
        "UPDATE config SET proximo_numero_ticket = ?1 WHERE id = 1",
        libsql::params![numero + 1],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(ConfirmarVentaOutput { numero_ticket, sin_conexion: false })
}

/// Comando público: si hay conexión, confirma la venta contra Turso
/// directo. Si no, la guarda en la cola local de pendientes Y la aplica
/// de inmediato contra la caché local (mismo esquema) para que el stock
/// que ve la caja quede correcto ya mismo, aunque no se haya sincronizado.
/// El número de ticket que se muestra en ese caso es provisional.
#[tauri::command]
pub async fn confirmar_venta(
    app: tauri::AppHandle,
    input: ConfirmarVentaInput,
) -> Result<ConfirmarVentaOutput, String> {
    if en_linea(&app).await {
        let conn = conexion(&app).await?;
        return confirmar_venta_interna(&conn, &input).await;
    }

    let cache = app.state::<crate::offline::EstadoCache>();
    crate::offline::encolar(&cache, "confirmar_venta", &input).await?;

    let conn_cache = cache.conectar().await?;
    let mut resultado = confirmar_venta_interna(&conn_cache, &input).await?;
    resultado.numero_ticket = format!("PEND-{}", resultado.numero_ticket);
    resultado.sin_conexion = true;
    Ok(resultado)
}

#[derive(Debug, Serialize)]
pub struct VentaItemStockPendiente {
    pub id: String,
    pub venta_id: String,
    pub numero_ticket: String,
    pub fecha_hora: String,
    pub vendedor_nombre: Option<String>,
    pub producto_nombre: String,
    pub cantidad_vendida: f64,
    pub stock_disponible_al_vender: Option<f64>,
    pub nota_cajero: Option<String>,
}

/// Todas las líneas de venta que se cobraron sin stock suficiente y
/// todavía no revisó un admin - ver el comentario de la migración
/// 0027_stock_insuficiente.sql. El frontend filtra esta misma lista según
/// el rol: el cajero ve solo las suyas (para poder explicar qué pasó,
/// nunca cerrarlas), el admin las ve todas (para corregir el inventario y
/// cerrarlas).
#[tauri::command]
pub async fn listar_ventas_stock_pendiente(app: tauri::AppHandle) -> Result<Vec<VentaItemStockPendiente>, String> {
    let conn = conexion(&app).await?;
    let mut filas = conn
        .query(
            "SELECT vi.id, vi.venta_id, v.numero_ticket, v.fecha_hora, v.vendedor_nombre, p.nombre, vi.cantidad, vi.stock_disponible_al_vender, vi.nota_cajero
             FROM venta_items vi
             JOIN ventas v ON v.id = vi.venta_id
             JOIN productos p ON p.id = vi.producto_id
             WHERE vi.stock_insuficiente = 1 AND vi.revisado_admin = 0
             ORDER BY v.fecha_hora DESC",
            (),
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut resultado = Vec::new();
    while let Some(fila) = filas.next().await.map_err(|e| e.to_string())? {
        resultado.push(VentaItemStockPendiente {
            id: fila.get(0).map_err(|e| e.to_string())?,
            venta_id: fila.get(1).map_err(|e| e.to_string())?,
            numero_ticket: fila.get(2).map_err(|e| e.to_string())?,
            fecha_hora: fila.get(3).map_err(|e| e.to_string())?,
            vendedor_nombre: fila.get(4).map_err(|e| e.to_string())?,
            producto_nombre: fila.get(5).map_err(|e| e.to_string())?,
            cantidad_vendida: fila.get(6).map_err(|e| e.to_string())?,
            stock_disponible_al_vender: fila.get(7).map_err(|e| e.to_string())?,
            nota_cajero: fila.get(8).map_err(|e| e.to_string())?,
        });
    }
    Ok(resultado)
}

/// El cajero deja su propia explicación de qué pasó — no cierra el caso
/// (eso lo hace solo un admin con resolver_stock_pendiente), así que no
/// hace falta validar ningún rol acá.
#[tauri::command]
pub async fn guardar_nota_cajero_stock(app: tauri::AppHandle, venta_item_id: String, nota: String) -> Result<(), String> {
    let conn = conexion(&app).await?;
    conn.execute(
        "UPDATE venta_items SET nota_cajero = ?1 WHERE id = ?2",
        libsql::params![nota, venta_item_id],
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Cierra el caso — solo admin (se valida en el frontend, como el resto de
/// los controles de admin de esta app). Se asume que antes de llamar esto
/// ya se corrigió el inventario real (a mano, o con editar_venta_items).
#[tauri::command]
pub async fn resolver_stock_pendiente(
    app: tauri::AppHandle,
    venta_item_id: String,
    admin_usuario: String,
    fecha_hora: String,
) -> Result<(), String> {
    let conn = conexion(&app).await?;
    conn.execute(
        "UPDATE venta_items SET revisado_admin = 1, revisado_por = ?1, revisado_en = ?2 WHERE id = ?3",
        libsql::params![admin_usuario, fecha_hora, venta_item_id],
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// El cajero marca una factura para que un admin la revise, dejando una
/// nota (ej. "Esta factura está duplicada por favor revisar"). No hace
/// falta validar ningún rol: cualquier usuario puede pedir una revisión.
#[tauri::command]
pub async fn enviar_factura_a_revision(
    app: tauri::AppHandle,
    id: String,
    venta_id: String,
    nota: String,
    usuario: String,
    fecha_hora: String,
) -> Result<(), String> {
    let conn = conexion(&app).await?;
    conn.execute(
        "INSERT INTO revisiones_factura (id, venta_id, nota, usuario, estado, created_at) VALUES (?1, ?2, ?3, ?4, 'PENDIENTE', ?5)",
        libsql::params![id, venta_id, nota, usuario, fecha_hora],
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct RevisionFactura {
    pub id: String,
    pub venta_id: String,
    pub numero_ticket: String,
    pub fecha_hora: String,
    pub cliente_nombre: Option<String>,
    pub nota: String,
    pub usuario: String,
    pub created_at: String,
}

/// Todas las facturas pendientes de revisión — alimenta la campana de
/// notificaciones de los admins (ver App.tsx), igual que
/// listar_ventas_stock_pendiente.
#[tauri::command]
pub async fn listar_facturas_en_revision(app: tauri::AppHandle) -> Result<Vec<RevisionFactura>, String> {
    let conn = conexion(&app).await?;
    let mut filas = conn
        .query(
            "SELECT r.id, r.venta_id, v.numero_ticket, v.fecha_hora, v.cliente_nombre, r.nota, r.usuario, r.created_at
             FROM revisiones_factura r
             JOIN ventas v ON v.id = r.venta_id
             WHERE r.estado = 'PENDIENTE'
             ORDER BY r.created_at DESC",
            (),
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut resultado = Vec::new();
    while let Some(fila) = filas.next().await.map_err(|e| e.to_string())? {
        resultado.push(RevisionFactura {
            id: fila.get(0).map_err(|e| e.to_string())?,
            venta_id: fila.get(1).map_err(|e| e.to_string())?,
            numero_ticket: fila.get(2).map_err(|e| e.to_string())?,
            fecha_hora: fila.get(3).map_err(|e| e.to_string())?,
            cliente_nombre: fila.get(4).map_err(|e| e.to_string())?,
            nota: fila.get(5).map_err(|e| e.to_string())?,
            usuario: fila.get(6).map_err(|e| e.to_string())?,
            created_at: fila.get(7).map_err(|e| e.to_string())?,
        });
    }
    Ok(resultado)
}

/// Cierra el caso — solo admin (se valida en el frontend, como el resto de
/// los controles de admin de esta app).
#[tauri::command]
pub async fn resolver_revision_factura(
    app: tauri::AppHandle,
    id: String,
    admin_usuario: String,
    fecha_hora: String,
) -> Result<(), String> {
    let conn = conexion(&app).await?;
    conn.execute(
        "UPDATE revisiones_factura SET estado = 'RESUELTA', resuelta_por = ?1, resuelta_en = ?2 WHERE id = ?3",
        libsql::params![admin_usuario, fecha_hora, id],
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Reemplaza los productos/cantidades de una venta ya registrada — pensado
/// para cuando la caja se equivocó al escanear algo (producto de más, de
/// menos, o cantidad mal tecleada). Solo admin (se valida en el frontend,
/// como el resto de los controles de admin de esta app). Por debajo:
/// devuelve el stock de las líneas viejas, borra esas líneas, aplica las
/// nuevas, y recalcula subtotal/total — el saldo pendiente (si la venta es
/// a crédito) se ajusta por la MISMA diferencia que cambió el total, nunca
/// por debajo de cero. No toca `pagos` ni `lotes_producto`: si hace falta
/// corregir el método de pago también, es un cambio aparte (ver
/// actualizarPago en Facturas.tsx); el costeo FIFO exacto de las líneas
/// viejas no se reconstruye, se ajusta directo sobre `stock_actual` — igual
/// de preciso que el resto de las correcciones administrativas de este
/// sistema.
#[tauri::command]
pub async fn editar_venta_items(
    app: tauri::AppHandle,
    venta_id: String,
    items: Vec<ItemVentaInput>,
) -> Result<(), String> {
    if items.is_empty() {
        return Err("La venta debe tener al menos un producto.".to_string());
    }
    for item in &items {
        if item.cantidad <= 0.0 {
            return Err("Una línea tiene una cantidad inválida.".to_string());
        }
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let fila = tx
        .query(
            "SELECT total_bs, iva_bs, tasa_cambio_dia, monto_pendiente_usd, pedido_delivery_id FROM ventas WHERE id = ?1",
            libsql::params![venta_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "La venta no existe.".to_string())?;
    let total_anterior: f64 = fila.get(0).map_err(|e| e.to_string())?;
    let iva_bs: f64 = fila.get(1).map_err(|e| e.to_string())?;
    let tasa: f64 = fila.get(2).map_err(|e| e.to_string())?;
    let pendiente_anterior: Option<f64> = fila.get(3).map_err(|e| e.to_string())?;
    let pedido_delivery_id: Option<String> = fila.get(4).map_err(|e| e.to_string())?;
    drop(fila);

    // El bloqueo es solo para ventas IMPORTADAS de un pedido de la app
    // (pedido_delivery_id presente) — las de delivery por WhatsApp, cargadas
    // a mano acá mismo con el check "Es delivery" de Venta.tsx, se editan
    // igual que cualquier otra venta de mostrador.
    if pedido_delivery_id.is_some() {
        return Err(
            "Esta venta vino de un pedido de la app de delivery — no se puede editar acá, hay que corregirla desde el pedido original.".to_string(),
        );
    }

    // Delta neto de stock por producto: positivo = se devuelve stock
    // (estaba en la línea vieja y ya no, o bajó la cantidad), negativo = se
    // descuenta de más (línea nueva o cantidad subió). Un mismo producto
    // puede aparecer en ambos lados (ej. solo cambió la cantidad), así que
    // se acumula en vez de aplicar dos updates sueltos.
    let mut deltas: std::collections::HashMap<String, f64> = std::collections::HashMap::new();

    let mut filas = tx
        .query(
            "SELECT producto_id, cantidad FROM venta_items WHERE venta_id = ?1",
            libsql::params![venta_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    while let Some(fila) = filas.next().await.map_err(|e| e.to_string())? {
        let producto_id: String = fila.get(0).map_err(|e| e.to_string())?;
        let cantidad: f64 = fila.get(1).map_err(|e| e.to_string())?;
        *deltas.entry(producto_id).or_insert(0.0) += cantidad;
    }
    drop(filas);

    tx.execute("DELETE FROM venta_items WHERE venta_id = ?1", libsql::params![venta_id.clone()])
        .await
        .map_err(|e| e.to_string())?;

    let mut subtotal_nuevo = 0.0;
    for item in &items {
        let subtotal_linea = item.precio_unit_bs * item.cantidad;
        subtotal_nuevo += subtotal_linea;

        tx.execute(
            "INSERT INTO venta_items (id, venta_id, producto_id, cantidad, precio_unit_bs, subtotal_bs)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5)",
            libsql::params![
                venta_id.clone(),
                item.producto_id.clone(),
                item.cantidad,
                item.precio_unit_bs,
                subtotal_linea,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        *deltas.entry(item.producto_id.clone()).or_insert(0.0) -= item.cantidad;
    }

    for (producto_id, delta) in &deltas {
        if delta.abs() < 0.0001 {
            continue;
        }
        tx.execute(
            "UPDATE productos SET stock_actual = stock_actual + ?1 WHERE id = ?2",
            libsql::params![*delta, producto_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;

        let tipo = if *delta > 0.0 { "ENTRADA" } else { "SALIDA" };
        tx.execute(
            "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, 'Corrección de productos de una venta (admin)', ?4, ?5)",
            libsql::params![producto_id.clone(), tipo, delta.abs(), venta_id.clone(), ahora_venezuela()],
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    let total_nuevo = subtotal_nuevo + iva_bs;
    let delta_usd = if tasa > 0.0 { (total_nuevo - total_anterior) / tasa } else { 0.0 };
    let pendiente_nuevo = pendiente_anterior.map(|p| (p + delta_usd).max(0.0));

    tx.execute(
        "UPDATE ventas SET subtotal_bs = ?1, total_bs = ?2, monto_pendiente_usd = ?3 WHERE id = ?4",
        libsql::params![subtotal_nuevo, total_nuevo, pendiente_nuevo, venta_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Reemplaza las líneas de pago (no-CRÉDITO) de una venta ya registrada —
/// pensado para cuando la caja se equivocó de método de pago, o cuando el
/// cliente pagó con más de un método y no quedó registrado así. Solo admin
/// (se valida en el frontend). La suma de los montos nuevos debe coincidir
/// con la suma de los montos viejos (tolerancia de 1 centavo): esto es una
/// REDISTRIBUCIÓN entre métodos, no una forma de cambiar cuánto se cobró —
/// para eso está editar_venta_items (que si cambia el total, ajusta el
/// pendiente a crédito, no los pagos ya hechos). La fila sintética
/// "CREDITO" (el saldo pendiente de una venta a crédito) nunca se toca acá.
#[tauri::command]
pub async fn editar_venta_pagos(
    app: tauri::AppHandle,
    venta_id: String,
    pagos: Vec<PagoVentaInput>,
) -> Result<(), String> {
    if pagos.is_empty() {
        return Err("La venta debe tener al menos un pago.".to_string());
    }
    for pago in &pagos {
        if pago.monto_bs <= 0.0 {
            return Err("Un pago tiene un monto inválido.".to_string());
        }
        if pago.metodo.trim().is_empty() {
            return Err("Un pago no tiene método.".to_string());
        }
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let existe = tx
        .query("SELECT id FROM ventas WHERE id = ?1", libsql::params![venta_id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if existe.is_none() {
        return Err("La venta no existe.".to_string());
    }
    drop(existe);

    let mut filas_viejas = tx
        .query(
            "SELECT monto_bs FROM pagos WHERE venta_id = ?1 AND metodo != 'CREDITO'",
            libsql::params![venta_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut suma_vieja = 0.0;
    while let Some(fila) = filas_viejas.next().await.map_err(|e| e.to_string())? {
        let monto: f64 = fila.get(0).map_err(|e| e.to_string())?;
        suma_vieja += monto;
    }
    drop(filas_viejas);

    let suma_nueva: f64 = pagos.iter().map(|p| p.monto_bs).sum();
    if (suma_nueva - suma_vieja).abs() > 0.01 {
        return Err(format!(
            "La suma de los pagos nuevos (Bs {suma_nueva:.2}) no coincide con lo que ya estaba cobrado (Bs {suma_vieja:.2}) — solo se puede redistribuir entre métodos, no cambiar el total cobrado."
        ));
    }

    tx.execute(
        "DELETE FROM pagos WHERE venta_id = ?1 AND metodo != 'CREDITO'",
        libsql::params![venta_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    for pago in &pagos {
        tx.execute(
            "INSERT INTO pagos (id, venta_id, metodo, monto_bs, referencia)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4)",
            libsql::params![venta_id.clone(), pago.metodo.clone(), pago.monto_bs, pago.referencia.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Elimina por completo una venta ya registrada — solo admin (se valida en
/// el frontend). Bloqueada si: vino de un pedido de delivery (hay que
/// corregirla desde ahí, para no desincronizar con la delivery-app), o si
/// el cliente ya hizo algún abono contra ella (borrar la venta dejaría ese
/// cobro sin factura a la que corresponder). El stock de cada línea se
/// devuelve, igual que en editar_venta_items.
async fn venta_bloqueo(tx: &libsql::Transaction, venta_id: &str) -> Result<Option<String>, String> {
    let fila = tx
        .query("SELECT COUNT(*) FROM cobros_cliente WHERE venta_id = ?1", libsql::params![venta_id.to_string()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    let abonos: i64 = match fila {
        Some(f) => f.get(0).map_err(|e| e.to_string())?,
        None => 0,
    };
    if abonos > 0 {
        return Ok(Some(
            "Esta venta ya tiene abonos de cliente registrados — no se puede eliminar (afectaría ese historial de cobros)."
                .to_string(),
        ));
    }
    Ok(None)
}

#[tauri::command]
pub async fn eliminar_venta(app: tauri::AppHandle, venta_id: String) -> Result<(), String> {
    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let fila = tx
        .query("SELECT pedido_delivery_id FROM ventas WHERE id = ?1", libsql::params![venta_id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "La venta no existe.".to_string())?;
    let pedido_delivery_id: Option<String> = fila.get(0).map_err(|e| e.to_string())?;
    drop(fila);

    // Mismo criterio que en editar_venta_items: solo se bloquean las
    // importadas de la app (pedido_delivery_id presente).
    if pedido_delivery_id.is_some() {
        return Err(
            "Esta venta vino de un pedido de la app de delivery — no se puede eliminar acá, hay que corregirla desde el pedido original."
                .to_string(),
        );
    }

    if let Some(motivo) = venta_bloqueo(&tx, &venta_id).await? {
        return Err(motivo);
    }

    let mut filas = tx
        .query(
            "SELECT producto_id, cantidad FROM venta_items WHERE venta_id = ?1",
            libsql::params![venta_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    while let Some(fila) = filas.next().await.map_err(|e| e.to_string())? {
        let producto_id: String = fila.get(0).map_err(|e| e.to_string())?;
        let cantidad: f64 = fila.get(1).map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE productos SET stock_actual = stock_actual + ?1 WHERE id = ?2",
            libsql::params![cantidad, producto_id],
        )
        .await
        .map_err(|e| e.to_string())?;
    }
    drop(filas);

    tx.execute(
        "DELETE FROM movimientos_inventario WHERE referencia = ?1",
        libsql::params![venta_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM pagos WHERE venta_id = ?1", libsql::params![venta_id.clone()])
        .await
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM venta_items WHERE venta_id = ?1", libsql::params![venta_id.clone()])
        .await
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM ventas WHERE id = ?1", libsql::params![venta_id.clone()])
        .await
        .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AjustarStockInput {
    /// Generado por el frontend UNA vez por intento y reutilizado en cada
    /// reintento (ver Movimientos.tsx) — sirve para detectar si este
    /// mismo ajuste ya se guardó, igual que en confirmar_venta_interna.
    id: String,
    producto_id: String,
    /// "ENTRADA" o "SALIDA". Igual que en Compras/Venta, la cantidad
    /// siempre se guarda en movimientos_inventario como magnitud
    /// positiva; la dirección la da este campo.
    tipo: String,
    cantidad: f64,
    motivo: String,
    fecha_hora: String,
}

/// Entrada o salida manual de stock (mermas, donaciones, corrección de
/// conteo físico, etc.) fuera del flujo de una venta o una compra. Suma o
/// resta el stock y dista el movimiento en una sola transacción atómica,
/// igual que confirmar_venta. Funciona igual contra la conexión remota o
/// la caché local (ver confirmar_venta_interna).
async fn ajustar_stock_interna(conn: &libsql::Connection, input: &AjustarStockInput) -> Result<(), String> {
    if input.cantidad <= 0.0 {
        return Err("La cantidad debe ser mayor a 0.".to_string());
    }
    let delta = match input.tipo.as_str() {
        "ENTRADA" => input.cantidad,
        "SALIDA" => -input.cantidad,
        otro => return Err(format!("Tipo de movimiento inválido: {otro}")),
    };
    let motivo = input.motivo.trim();
    if motivo.is_empty() {
        return Err("Indica un motivo para el movimiento.".to_string());
    }

    // Idempotencia: mismo criterio que confirmar_venta_interna — si la
    // conexión se corta justo después de guardar pero antes de que la
    // respuesta llegara, un reintento con el mismo id no debe volver a
    // sumar/restar el stock.
    let ya_existe = conn
        .query("SELECT 1 FROM movimientos_inventario WHERE referencia = ?1", libsql::params![input.id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if ya_existe.is_some() {
        return Ok(());
    }

    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let existe = tx
        .query("SELECT stock_actual FROM productos WHERE id = ?1", libsql::params![input.producto_id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if existe.is_none() {
        return Err("El producto no existe.".to_string());
    }

    tx.execute(
        "UPDATE productos SET stock_actual = stock_actual + ?1 WHERE id = ?2",
        libsql::params![delta, input.producto_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    if input.tipo == "SALIDA" {
        consumir_stock_fifo(&tx, &input.producto_id, input.cantidad).await?;
    } else {
        crear_lote_con_costo_actual(&tx, &input.producto_id, input.cantidad).await?;
    }

    tx.execute(
        "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
         VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5, ?6)",
        libsql::params![
            input.producto_id.clone(),
            input.tipo.clone(),
            input.cantidad,
            motivo,
            input.id.clone(),
            input.fecha_hora.clone()
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Serialize)]
pub struct AjustarStockOutput {
    sin_conexion: bool,
}

#[tauri::command]
pub async fn ajustar_stock(app: tauri::AppHandle, input: AjustarStockInput) -> Result<AjustarStockOutput, String> {
    if en_linea(&app).await {
        let conn = conexion(&app).await?;
        ajustar_stock_interna(&conn, &input).await?;
        return Ok(AjustarStockOutput { sin_conexion: false });
    }

    let cache = app.state::<crate::offline::EstadoCache>();
    crate::offline::encolar(&cache, "ajustar_stock", &input).await?;

    let conn_cache = cache.conectar().await?;
    ajustar_stock_interna(&conn_cache, &input).await?;
    Ok(AjustarStockOutput { sin_conexion: true })
}

#[derive(Debug, Deserialize, Serialize)]
pub struct DesglosarProductoInput {
    /// Generado por el frontend UNA vez por intento y reutilizado en cada
    /// reintento (ver Movimientos.tsx) — sirve para detectar si este
    /// mismo desglose ya se guardó, igual que en confirmar_venta_interna.
    /// También se usa como "referencia" para vincular los dos movimientos
    /// de inventario que genera (salida del origen + entrada al destino).
    id: String,
    producto_origen_id: String,
    producto_destino_id: String,
    /// Cuántas unidades del producto origen se rompen (ej. 1 paquete).
    cantidad_origen: f64,
    /// Cuántas unidades del producto destino se generan (ej. 20
    /// cigarrillos) — no tiene que ser un múltiplo "redondo", lo decide
    /// quien hace el desglose.
    unidades_generadas: f64,
    motivo: String,
    fecha_hora: String,
}

/// Convierte stock de un producto (ej. una caja de cigarrillos) en stock
/// de OTRO producto del catálogo (ej. cigarrillos sueltos, con su propio
/// código de barras) — el caso típico es vender por unidad algo que se
/// compra empaquetado. Es una SALIDA del origen y una ENTRADA al destino
/// en una sola transacción atómica: el origen se descuenta por FIFO (con
/// el costo real del lote que se está partiendo) y ese costo, dividido
/// entre las unidades generadas, es el costo del lote nuevo del destino —
/// así la ganancia de vender por unidad queda calculada correctamente en
/// vez de heredar a ciegas el costo que ya tenía el destino.
async fn desglosar_producto_interna(conn: &libsql::Connection, input: &DesglosarProductoInput) -> Result<(), String> {
    if input.cantidad_origen <= 0.0 {
        return Err("La cantidad a desglosar debe ser mayor a 0.".to_string());
    }
    if input.unidades_generadas <= 0.0 {
        return Err("Las unidades generadas deben ser mayor a 0.".to_string());
    }
    if input.producto_origen_id == input.producto_destino_id {
        return Err("El producto de origen y el de destino no pueden ser el mismo.".to_string());
    }
    let motivo = input.motivo.trim();
    let motivo = if motivo.is_empty() { "Desglose" } else { motivo };

    // Idempotencia: mismo criterio que confirmar_venta_interna.
    let ya_existe = conn
        .query("SELECT 1 FROM movimientos_inventario WHERE referencia = ?1", libsql::params![input.id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if ya_existe.is_some() {
        return Ok(());
    }

    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let existe_destino = tx
        .query(
            "SELECT margen_porcentaje FROM productos WHERE id = ?1",
            libsql::params![input.producto_destino_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "El producto de destino no existe.".to_string())?;
    let margen_destino: Option<f64> = existe_destino.get(0).map_err(|e| e.to_string())?;

    // Respaldo para productos sin lotes todavía (ej. dados de alta desde el
    // formulario rápido de Inventario, que no crea lote) — sin esto,
    // consumir_stock_fifo no encuentra nada que descontar y el costo del
    // desglose saldría en 0, como si el producto no costara nada.
    let costo_actual_origen: f64 = tx
        .query(
            "SELECT costo_actual_usd FROM productos WHERE id = ?1",
            libsql::params![input.producto_origen_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "El producto de origen no existe.".to_string())?
        .get(0)
        .map_err(|e| e.to_string())?;

    tx.execute(
        "UPDATE productos SET stock_actual = stock_actual - ?1 WHERE id = ?2",
        libsql::params![input.cantidad_origen, input.producto_origen_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    let costo_total_origen = consumir_stock_fifo(&tx, &input.producto_origen_id, input.cantidad_origen).await?;
    let costo_total_origen = if costo_total_origen.abs() < 0.0000001 {
        costo_actual_origen * input.cantidad_origen
    } else {
        costo_total_origen
    };
    let costo_unitario_destino = costo_total_origen / input.unidades_generadas;

    let tenia_stock_vigente_destino: i64 = tx
        .query(
            "SELECT COUNT(*) FROM lotes_producto WHERE producto_id = ?1 AND cantidad_restante > 0",
            libsql::params![input.producto_destino_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .map(|f| f.get::<i64>(0).unwrap_or(0))
        .unwrap_or(0);

    tx.execute(
        "INSERT INTO lotes_producto (id, producto_id, costo_unitario_usd, margen_porcentaje, cantidad_inicial, cantidad_restante, factura_compra_id)
         VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?4, NULL)",
        libsql::params![
            input.producto_destino_id.clone(),
            costo_unitario_destino,
            margen_destino.unwrap_or(0.0),
            input.unidades_generadas,
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    if tenia_stock_vigente_destino == 0 {
        tx.execute(
            "UPDATE productos SET costo_actual_usd = ?1, margen_porcentaje = ?2 WHERE id = ?3",
            libsql::params![costo_unitario_destino, margen_destino.unwrap_or(0.0), input.producto_destino_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    tx.execute(
        "UPDATE productos
         SET stock_actual = stock_actual + ?1,
             activo = 1
         WHERE id = ?2",
        libsql::params![input.unidades_generadas, input.producto_destino_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    let referencia = input.id.clone();

    tx.execute(
        "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
         VALUES (lower(hex(randomblob(16))), ?1, 'SALIDA', ?2, ?3, ?4, ?5)",
        libsql::params![
            input.producto_origen_id.clone(),
            input.cantidad_origen,
            format!("Desglose: {motivo}"),
            referencia.clone(),
            input.fecha_hora.clone(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.execute(
        "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
         VALUES (lower(hex(randomblob(16))), ?1, 'ENTRADA', ?2, ?3, ?4, ?5)",
        libsql::params![
            input.producto_destino_id.clone(),
            input.unidades_generadas,
            format!("Desglose: {motivo}"),
            referencia,
            input.fecha_hora.clone(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Serialize)]
pub struct DesglosarProductoOutput {
    sin_conexion: bool,
}

#[tauri::command]
pub async fn desglosar_producto(app: tauri::AppHandle, input: DesglosarProductoInput) -> Result<DesglosarProductoOutput, String> {
    if en_linea(&app).await {
        let conn = conexion(&app).await?;
        desglosar_producto_interna(&conn, &input).await?;
        return Ok(DesglosarProductoOutput { sin_conexion: false });
    }

    let cache = app.state::<crate::offline::EstadoCache>();
    crate::offline::encolar(&cache, "desglosar_producto", &input).await?;

    let conn_cache = cache.conectar().await?;
    desglosar_producto_interna(&conn_cache, &input).await?;
    Ok(DesglosarProductoOutput { sin_conexion: true })
}

const EPS: f64 = 0.01;

#[derive(Debug, Deserialize)]
pub struct AbonoClienteInput {
    venta_id: String,
    monto_usd: f64,
    tasa_cambio_dia: f64,
    monto_bs: f64,
    metodo: Option<String>,
}

/// Abono de un cliente a una venta a crédito. El saldo pendiente se lee
/// de la propia venta DENTRO de la transacción (no del valor que ya tenía
/// el frontend en memoria, que puede estar desactualizado) para que la
/// validación "no puede abonar más de lo que debe" sea confiable incluso
/// si algo más tocó esa venta mientras el formulario estaba abierto.
#[tauri::command]
pub async fn registrar_abono_cliente(app: tauri::AppHandle, input: AbonoClienteInput) -> Result<(), String> {
    if input.monto_usd <= 0.0 {
        return Err("El monto debe ser mayor a 0.".to_string());
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let fila = tx
        .query(
            "SELECT monto_pendiente_usd FROM ventas WHERE id = ?1 AND estado = 'CREDITO_PENDIENTE'",
            libsql::params![input.venta_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;

    let pendiente = match fila {
        Some(f) => {
            let v: Option<f64> = f.get(0).map_err(|e| e.to_string())?;
            v.ok_or_else(|| "Esa venta ya no tiene saldo pendiente.".to_string())?
        }
        None => return Err("Esa venta ya no tiene saldo pendiente.".to_string()),
    };

    if input.monto_usd > pendiente + EPS {
        return Err(format!(
            "Ese monto equivale a USD {:.2}, pero la deuda es de solo USD {:.2}.",
            input.monto_usd, pendiente
        ));
    }

    let nuevo_pendiente = (pendiente - input.monto_usd).max(0.0);

    tx.execute(
        "INSERT INTO cobros_cliente (id, venta_id, monto_usd, tasa_cambio_dia, monto_bs, metodo, created_at)
         VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5, ?6)",
        libsql::params![
            input.venta_id.clone(),
            input.monto_usd,
            input.tasa_cambio_dia,
            input.monto_bs,
            input.metodo.clone(),
            ahora_venezuela()
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.execute(
        "UPDATE ventas
         SET monto_pendiente_usd = ?1,
             estado = CASE WHEN ?1 <= 0.01 THEN 'CREDITO_PAGADO' ELSE estado END
         WHERE id = ?2",
        libsql::params![nuevo_pendiente, input.venta_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct AbonoClienteTotalInput {
    cliente_cedula: String,
    monto_usd: f64,
    tasa_cambio_dia: f64,
    metodo: Option<String>,
}

/// Abono de un cliente aplicado a su DEUDA TOTAL (todas las ventas a
/// crédito pendientes), no a una factura puntual — así lo pidió el
/// negocio: el cliente paga "lo que debe" y el sistema reparte ese pago
/// entre sus ventas pendientes, de la más vieja a la más nueva, hasta
/// agotar el monto. El saldo total se recalcula DENTRO de la transacción
/// (no el que tenía el frontend en memoria) por la misma razón que en
/// registrar_abono_cliente.
#[tauri::command]
pub async fn registrar_abono_cliente_total(
    app: tauri::AppHandle,
    input: AbonoClienteTotalInput,
) -> Result<(), String> {
    if input.monto_usd <= 0.0 {
        return Err("El monto debe ser mayor a 0.".to_string());
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let mut ventas: Vec<(String, f64)> = Vec::new();
    let mut filas = tx
        .query(
            "SELECT id, monto_pendiente_usd FROM ventas
             WHERE cliente_cedula = ?1 AND estado = 'CREDITO_PENDIENTE'
             ORDER BY fecha_hora ASC",
            libsql::params![input.cliente_cedula.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    while let Some(f) = filas.next().await.map_err(|e| e.to_string())? {
        let id: String = f.get(0).map_err(|e| e.to_string())?;
        let pendiente: f64 = f.get(1).map_err(|e| e.to_string())?;
        ventas.push((id, pendiente));
    }
    drop(filas);

    let total_pendiente: f64 = ventas.iter().map(|(_, p)| p).sum();
    if ventas.is_empty() {
        return Err("Ese cliente ya no tiene deuda pendiente.".to_string());
    }
    if input.monto_usd > total_pendiente + EPS {
        return Err(format!(
            "Ese monto equivale a USD {:.2}, pero la deuda total es de solo USD {:.2}.",
            input.monto_usd, total_pendiente
        ));
    }

    let mut restante = input.monto_usd;

    for (venta_id, pendiente) in ventas {
        if restante <= EPS {
            break;
        }
        let aplicado = restante.min(pendiente);
        let nuevo_pendiente = (pendiente - aplicado).max(0.0);

        tx.execute(
            "INSERT INTO cobros_cliente (id, venta_id, monto_usd, tasa_cambio_dia, monto_bs, metodo, created_at)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5, ?6)",
            libsql::params![
                venta_id.clone(),
                aplicado,
                input.tasa_cambio_dia,
                aplicado * input.tasa_cambio_dia,
                input.metodo.clone(),
                ahora_venezuela(),
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        tx.execute(
            "UPDATE ventas
             SET monto_pendiente_usd = ?1,
                 estado = CASE WHEN ?1 <= 0.01 THEN 'CREDITO_PAGADO' ELSE estado END
             WHERE id = ?2",
            libsql::params![nuevo_pendiente, venta_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;

        restante -= aplicado;
    }

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct PagoProveedorInput {
    factura_compra_id: String,
    monto_usd: f64,
    tasa_cambio_dia: f64,
    monto_bs: f64,
    metodo: Option<String>,
    referencia: Option<String>,
}

/// Pago a una factura de proveedor. Misma idea que registrar_abono_cliente:
/// el saldo se lee de la factura dentro de la transacción, no del valor
/// que traía el frontend.
#[tauri::command]
pub async fn registrar_pago_proveedor(app: tauri::AppHandle, input: PagoProveedorInput) -> Result<(), String> {
    if input.monto_usd <= 0.0 {
        return Err("El monto debe ser mayor a 0.".to_string());
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let fila = tx
        .query(
            "SELECT monto_total_usd, monto_pagado_usd FROM facturas_compra WHERE id = ?1 AND estado != 'PAGADA'",
            libsql::params![input.factura_compra_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Esa factura ya está pagada o no existe.".to_string())?;
    let total: f64 = fila.get(0).map_err(|e| e.to_string())?;
    let pagado: f64 = fila.get(1).map_err(|e| e.to_string())?;
    let saldo = total - pagado;

    if input.monto_usd > saldo + EPS {
        return Err(format!(
            "Ese monto equivale a USD {:.2}, pero el saldo es de solo USD {:.2}.",
            input.monto_usd, saldo
        ));
    }

    let nuevo_pagado = pagado + input.monto_usd;
    let saldada = total - nuevo_pagado <= EPS;

    tx.execute(
        "INSERT INTO pagos_proveedor (id, factura_compra_id, monto_usd, tasa_cambio_dia, monto_bs, metodo, referencia, created_at)
         VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        libsql::params![
            input.factura_compra_id.clone(),
            input.monto_usd,
            input.tasa_cambio_dia,
            input.monto_bs,
            input.metodo.clone(),
            input.referencia.clone(),
            ahora_venezuela(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.execute(
        "UPDATE facturas_compra SET monto_pagado_usd = ?1, estado = ?2 WHERE id = ?3",
        libsql::params![
            nuevo_pagado,
            if saldada { "PAGADA" } else { "PARCIAL" },
            input.factura_compra_id.clone(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AjustarFacturaCompraInput {
    factura_compra_id: String,
    // El monto REAL que hay que pagar, no la diferencia — más fácil de
    // teclear cuando ya se sabe "esta factura en realidad quedó en 23".
    nuevo_monto_total_usd: f64,
    motivo: String,
}

/// Corrige el monto total de una factura de proveedor después de creada —
/// para cuando lo que realmente hay que pagarle al proveedor cambió (se
/// devolvió un producto, un descuento de último momento, etc.) y ya no
/// coincide con el total original. Sin esto, la factura queda "pendiente"
/// para siempre por una diferencia que ya no existe. No toca el stock ni
/// los ítems de la factura — solo el monto a pagar; si hace falta corregir
/// también las cantidades/productos, se hace aparte desde Compras (mientras
/// la factura siga "editable") o con un ajuste de stock manual.
#[tauri::command]
pub async fn ajustar_factura_compra(app: tauri::AppHandle, input: AjustarFacturaCompraInput) -> Result<(), String> {
    if input.nuevo_monto_total_usd < 0.0 {
        return Err("El nuevo monto no puede ser negativo.".to_string());
    }
    if input.motivo.trim().is_empty() {
        return Err("Indica el motivo del ajuste (ej. producto devuelto, descuento).".to_string());
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let fila = tx
        .query(
            "SELECT monto_total_usd, monto_pagado_usd FROM facturas_compra WHERE id = ?1",
            libsql::params![input.factura_compra_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Esa factura no existe.".to_string())?;
    let total_anterior: f64 = fila.get(0).map_err(|e| e.to_string())?;
    let pagado: f64 = fila.get(1).map_err(|e| e.to_string())?;

    if input.nuevo_monto_total_usd < pagado - EPS {
        return Err(format!(
            "El nuevo monto (USD {:.2}) no puede ser menor a lo que ya se pagó (USD {:.2}).",
            input.nuevo_monto_total_usd, pagado
        ));
    }

    let saldada = input.nuevo_monto_total_usd - pagado <= EPS;
    let nuevo_estado = if saldada {
        "PAGADA"
    } else if pagado > EPS {
        "PARCIAL"
    } else {
        "PENDIENTE"
    };

    tx.execute(
        "UPDATE facturas_compra SET monto_total_usd = ?1, estado = ?2 WHERE id = ?3",
        libsql::params![input.nuevo_monto_total_usd, nuevo_estado, input.factura_compra_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.execute(
        "INSERT INTO ajustes_factura_compra (id, factura_compra_id, monto_anterior_usd, monto_nuevo_usd, motivo, created_at)
         VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5)",
        libsql::params![
            input.factura_compra_id.clone(),
            total_anterior,
            input.nuevo_monto_total_usd,
            input.motivo.trim().to_string(),
            ahora_venezuela(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ItemNotaCreditoCompraInput {
    producto_id: String,
    cantidad: f64,
    /// El costo que aparece en la nota del proveedor. Sin él se usa el de la
    /// factura, y es obligatorio si el producto no está en ella.
    costo_unitario_usd: Option<f64>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct RegistrarNotaCreditoCompraInput {
    id: String,
    factura_compra_id: String,
    items: Vec<ItemNotaCreditoCompraInput>,
    motivo: String,
    fecha_hora: String,
}

/// Nota de crédito de un proveedor contra una factura ya registrada — a
/// diferencia de ajustar_factura_compra (que solo corrige el monto a
/// mano), esto es para cuando de verdad se devuelve mercancía: por cada
/// producto, rebaja el stock (con su propio movimiento de salida, mismo
/// consumir_stock_fifo que usa cualquier otra salida) y usa el costo
/// unitario DE ESA FACTURA (no el costo_actual_usd de hoy) para calcular
/// cuánto baja el monto a pagar — así stock y factura quedan
/// sincronizados en una sola operación atómica, sin tener que calcular el
/// descuento a mano como con "ajustar monto". Quien registra la nota puede
/// indicar otro costo, porque el proveedor puede acreditar mercancía vencida
/// de una entrega anterior, a su precio de entonces y aunque ya esté pagada.
#[tauri::command]
pub async fn registrar_nota_credito_compra(app: tauri::AppHandle, input: RegistrarNotaCreditoCompraInput) -> Result<(), String> {
    let conn = conexion(&app).await?;
    registrar_nota_credito_compra_interna(&conn, &input).await
}

async fn registrar_nota_credito_compra_interna(
    conn: &libsql::Connection,
    input: &RegistrarNotaCreditoCompraInput,
) -> Result<(), String> {
    if input.items.is_empty() {
        return Err("Agrega al menos un producto a la nota de crédito.".to_string());
    }
    if input.motivo.trim().is_empty() {
        return Err("Indica el motivo de la nota de crédito.".to_string());
    }
    for item in &input.items {
        if item.cantidad <= 0.0 {
            return Err("La cantidad de cada producto debe ser mayor a 0.".to_string());
        }
    }

    // Idempotencia — mismo criterio que ajustar_stock_interna: si esta
    // nota ya se guardó (reintento tras un corte justo después de
    // confirmar), no se vuelve a rebajar stock ni el monto de la factura.
    let ya_existe = conn
        .query("SELECT 1 FROM notas_credito_compra WHERE id = ?1", libsql::params![input.id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if ya_existe.is_some() {
        return Ok(());
    }

    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let fila = tx
        .query(
            "SELECT monto_total_usd, monto_pagado_usd FROM facturas_compra WHERE id = ?1",
            libsql::params![input.factura_compra_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Esa factura no existe.".to_string())?;
    let total_actual: f64 = fila.get(0).map_err(|e| e.to_string())?;
    let pagado: f64 = fila.get(1).map_err(|e| e.to_string())?;

    let mut monto_total_credito = 0.0_f64;
    // Sus líneas apuntan a la nota, que solo se puede crear al conocer el
    // total: se insertan después de ella.
    let mut lineas_nota: Vec<(String, f64, f64)> = Vec::with_capacity(input.items.len());

    for item in &input.items {
        let fila_item = tx
            .query(
                "SELECT costo_unitario_usd FROM items_factura_compra WHERE factura_compra_id = ?1 AND producto_id = ?2",
                libsql::params![input.factura_compra_id.clone(), item.producto_id.clone()],
            )
            .await
            .map_err(|e| e.to_string())?
            .next()
            .await
            .map_err(|e| e.to_string())?;
        let costo_unitario: f64 = match (item.costo_unitario_usd, fila_item) {
            (Some(costo), _) if costo.is_finite() && costo > 0.0 => costo,
            (None, Some(fila)) => fila.get(0).map_err(|e| e.to_string())?,
            _ => return Err("Indica un costo mayor a 0 para cada producto de la nota.".to_string()),
        };

        let fila_stock = tx
            .query("SELECT stock_actual FROM productos WHERE id = ?1", libsql::params![item.producto_id.clone()])
            .await
            .map_err(|e| e.to_string())?
            .next()
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Ese producto no existe.".to_string())?;
        let stock_actual: f64 = fila_stock.get(0).map_err(|e| e.to_string())?;
        if item.cantidad > stock_actual + EPS {
            return Err(format!(
                "No puedes acreditar {:.2} unidades: en stock solo quedan {:.2} (probablemente ya se vendieron o se movieron).",
                item.cantidad, stock_actual
            ));
        }

        tx.execute(
            "UPDATE productos SET stock_actual = stock_actual - ?1 WHERE id = ?2",
            libsql::params![item.cantidad, item.producto_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;

        consumir_stock_fifo(&tx, &item.producto_id, item.cantidad).await?;

        tx.execute(
            "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
             VALUES (lower(hex(randomblob(16))), ?1, 'SALIDA', ?2, ?3, ?4, ?5)",
            libsql::params![
                item.producto_id.clone(),
                item.cantidad,
                format!("Nota de crédito: {}", input.motivo.trim()),
                input.id.clone(),
                input.fecha_hora.clone(),
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        lineas_nota.push((item.producto_id.clone(), item.cantidad, costo_unitario));
        monto_total_credito += item.cantidad * costo_unitario;
    }

    let nuevo_total = total_actual - monto_total_credito;
    if nuevo_total < pagado - EPS {
        return Err(format!(
            "Esta nota de crédito (USD {:.2}) dejaría la factura en USD {:.2}, por debajo de lo ya pagado (USD {:.2}) — ajusta el pago primero.",
            monto_total_credito, nuevo_total, pagado
        ));
    }
    let saldada = nuevo_total - pagado <= EPS;
    let nuevo_estado = if saldada {
        "PAGADA"
    } else if pagado > EPS {
        "PARCIAL"
    } else {
        "PENDIENTE"
    };

    tx.execute(
        "UPDATE facturas_compra SET monto_total_usd = ?1, estado = ?2 WHERE id = ?3",
        libsql::params![nuevo_total, nuevo_estado, input.factura_compra_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.execute(
        "INSERT INTO notas_credito_compra (id, factura_compra_id, monto_total_usd, motivo, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        libsql::params![
            input.id.clone(),
            input.factura_compra_id.clone(),
            monto_total_credito,
            input.motivo.trim().to_string(),
            input.fecha_hora.clone(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    for (producto_id, cantidad, costo_unitario) in lineas_nota {
        tx.execute(
            "INSERT INTO items_nota_credito_compra (id, nota_credito_id, producto_id, cantidad, costo_unitario_usd)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4)",
            libsql::params![input.id.clone(), producto_id, cantidad, costo_unitario],
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
pub struct CambiarProveedorFacturaCompraInput {
    factura_compra_id: String,
    nuevo_proveedor_id: String,
}

/// Corrige el proveedor asignado a una factura de compra después de
/// creada — para cuando se cargó bajo el proveedor equivocado por error.
/// A diferencia de editar_factura_compra/eliminar_factura_compra, esto NO
/// pasa por factura_compra_bloqueo: el proveedor no tiene ninguna relación
/// con el stock, los lotes ni los movimientos de inventario (esos se
/// referencian por producto y por factura, nunca por proveedor), así que
/// corregirlo es seguro incluso después de que ya se vendió algo de lo que
/// trajo esa factura o de que se le pagó al proveedor — el pago y el saldo
/// simplemente pasan a contar para el proveedor correcto. Mismo criterio
/// que ajustar_factura_compra (corrige el monto sin tocar stock).
#[tauri::command]
pub async fn cambiar_proveedor_factura_compra(
    app: tauri::AppHandle,
    input: CambiarProveedorFacturaCompraInput,
) -> Result<(), String> {
    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let existe_factura = tx
        .query("SELECT 1 FROM facturas_compra WHERE id = ?1", libsql::params![input.factura_compra_id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if existe_factura.is_none() {
        return Err("Esa factura no existe.".to_string());
    }

    let existe_proveedor = tx
        .query("SELECT 1 FROM proveedores WHERE id = ?1", libsql::params![input.nuevo_proveedor_id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if existe_proveedor.is_none() {
        return Err("Ese proveedor no existe.".to_string());
    }

    tx.execute(
        "UPDATE facturas_compra SET proveedor_id = ?1 WHERE id = ?2",
        libsql::params![input.nuevo_proveedor_id.clone(), input.factura_compra_id.clone()],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ItemConsumoInternoInput {
    producto_id: String,
    cantidad: f64,
    motivo: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ConsumoInternoInput {
    /// Generado por el frontend UNA vez por intento y reutilizado en cada
    /// reintento (ver Venta.tsx) — se guarda como "referencia" en cada
    /// movimiento de este lote, para detectar si ya se guardó, igual que
    /// en confirmar_venta_interna.
    id: String,
    fecha_hora: String,
    items: Vec<ItemConsumoInternoInput>,
}

/// Consumo interno: productos que salen del inventario sin ser una venta
/// (mermas, muestras, uso propio del negocio). El cajero los va agregando
/// a una lista en pantalla durante el día (ver Venta.tsx) y esto se llama
/// una sola vez, con todo lo acumulado, al cerrar — en una transacción
/// atómica igual que confirmar_venta y ajustar_stock. Funciona igual
/// contra la conexión remota o la caché local.
async fn registrar_consumo_interno_interna(
    conn: &libsql::Connection,
    input: &ConsumoInternoInput,
) -> Result<(), String> {
    if input.items.is_empty() {
        return Err("No hay productos en la lista de consumo interno.".to_string());
    }

    // Idempotencia: mismo criterio que confirmar_venta_interna.
    let ya_existe = conn
        .query("SELECT 1 FROM movimientos_inventario WHERE referencia = ?1", libsql::params![input.id.clone()])
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if ya_existe.is_some() {
        return Ok(());
    }

    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    for item in &input.items {
        if item.cantidad <= 0.0 {
            return Err("Hay una línea con cantidad inválida.".to_string());
        }
        let motivo = item.motivo.trim();
        let motivo = if motivo.is_empty() { "Consumo interno" } else { motivo };

        // Vender/consumir hasta agotar el stock ya no desactiva el producto
        // solo — se puede seguir buscando y vendiendo aunque quede en 0 (o
        // negativo). Un producto solo se desactiva a mano, desde Inventario.
        tx.execute(
            "UPDATE productos SET stock_actual = stock_actual - ?1 WHERE id = ?2",
            libsql::params![item.cantidad, item.producto_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;

        consumir_stock_fifo(&tx, &item.producto_id, item.cantidad).await?;

        tx.execute(
            "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
             VALUES (lower(hex(randomblob(16))), ?1, 'SALIDA', ?2, ?3, ?4, ?5)",
            libsql::params![item.producto_id.clone(), item.cantidad, motivo, input.id.clone(), input.fecha_hora.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Serialize)]
pub struct ConsumoInternoOutput {
    sin_conexion: bool,
}

#[tauri::command]
pub async fn registrar_consumo_interno(
    app: tauri::AppHandle,
    input: ConsumoInternoInput,
) -> Result<ConsumoInternoOutput, String> {
    if en_linea(&app).await {
        let conn = conexion(&app).await?;
        registrar_consumo_interno_interna(&conn, &input).await?;
        return Ok(ConsumoInternoOutput { sin_conexion: false });
    }

    let cache = app.state::<crate::offline::EstadoCache>();
    crate::offline::encolar(&cache, "registrar_consumo_interno", &input).await?;

    let conn_cache = cache.conectar().await?;
    registrar_consumo_interno_interna(&conn_cache, &input).await?;
    Ok(ConsumoInternoOutput { sin_conexion: true })
}

#[derive(Debug, Deserialize)]
pub struct ItemFacturaCompraInput {
    /// Id del producto — ya generado en el frontend con crypto.randomUUID()
    /// tanto si es nuevo (todavía no existe en la tabla) como si ya existe.
    producto_id: String,
    es_nuevo: bool,
    codigo_barra: String,
    /// Código interno del proveedor (como aparece en su factura) — NO es
    /// el código de barras de venta. Solo sirve para reconocer el mismo
    /// producto en compras futuras a ese proveedor antes de que tenga un
    /// código de barras real asignado en tienda.
    codigo_proveedor: Option<String>,
    nombre: String,
    /// Solo se usa si es_nuevo — se busca por nombre y se crea si no existe.
    categoria_nombre: Option<String>,
    cajas: f64,
    unidad_suelta: f64,
    unidades_por_paquete: f64,
    /// = cajas * unidades_por_paquete + unidad_suelta, ya calculado en JS.
    cantidad_total: f64,
    costo_unitario_usd: f64,
    margen_aplicado: f64,
    precio_venta_bs: f64,
    /// Solo informativo — el IVA y el descuento ya vienen incluidos en
    /// costo_unitario_usd (calculado en el frontend); esto se guarda aparte
    /// para poder mostrarlo en el detalle de la factura.
    aplica_iva: bool,
    tasa_iva_aplicada: f64,
    aplica_descuento: bool,
    descuento_aplicado: f64,
    /// Costo/margen/precio que queda VIGENTE para el producto tras esta
    /// compra — el promedio ponderado entre el stock que ya tenía (a su
    /// costo anterior) y esta compra nueva, ya confirmado por la persona en
    /// Compras.tsx antes de guardar. Si el producto es nuevo o no tenía
    /// stock, es igual a costo_unitario_usd/margen_aplicado/precio_venta_bs
    /// de esta línea. Reemplaza al viejo esquema "el lote más viejo manda
    /// hasta agotarse": ahora el precio de venta cambia de una vez, sin
    /// esperar a que se venda el stock que ya había.
    costo_vigente_usd: f64,
    margen_vigente: f64,
    precio_venta_vigente_bs: f64,
}

#[derive(Debug, Deserialize)]
pub struct FacturaCompraInput {
    id: String,
    proveedor_id: String,
    numero_factura: String,
    fecha_hora: String,
    moneda: String,
    tasa_cambio_dia: f64,
    items: Vec<ItemFacturaCompraInput>,
}

#[derive(Debug, Serialize)]
pub struct FacturaCompraOutput {
    monto_total_usd: f64,
}

/// Antes de insertar nada, revisa que ningún producto "nuevo" de la
/// factura tenga un código de barras repetido — ni contra otra línea de
/// esta misma factura, ni contra uno que ya exista en el catálogo. Sin
/// esto, el primer aviso del problema era el error crudo de SQLite al
/// intentar el INSERT ("UNIQUE constraint failed: productos.codigo_barra"),
/// que no dice ni el producto ni el código — acá se detecta antes y se
/// arma un mensaje que señala exactamente cuál línea es.
async fn validar_codigos_barra_nuevos(tx: &libsql::Transaction, items: &[ItemFacturaCompraInput]) -> Result<(), String> {
    let mut vistos: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    for item in items {
        if !item.es_nuevo {
            continue;
        }
        let codigo = item.codigo_barra.as_str();
        if let Some(otro_nombre) = vistos.get(codigo) {
            return Err(format!(
                "\"{}\" y \"{}\" tienen el mismo código de barras (\"{codigo}\") en esta factura — corrige uno de los dos.",
                otro_nombre, item.nombre
            ));
        }
        vistos.insert(codigo, item.nombre.as_str());

        let existente = tx
            .query("SELECT nombre FROM productos WHERE codigo_barra = ?1", libsql::params![codigo.to_string()])
            .await
            .map_err(|e| e.to_string())?
            .next()
            .await
            .map_err(|e| e.to_string())?;
        if let Some(fila) = existente {
            let nombre_existente: String = fila.get(0).map_err(|e| e.to_string())?;
            return Err(format!(
                "El código de barras \"{codigo}\" de \"{}\" ya pertenece a \"{nombre_existente}\" en tu catálogo — búscalo en vez de crearlo de nuevo.",
                item.nombre
            ));
        }
    }
    Ok(())
}

/// Inserta las líneas de una factura de compra (productos nuevos si hace
/// falta, la línea en `items_factura_compra`, el lote FIFO y el
/// movimiento de inventario de cada una) contra una factura ya existente
/// en `factura_id` — lo comparten `guardar_factura_compra` (factura recién
/// creada) y `editar_factura_compra` (factura existente, tras deshacer sus
/// líneas viejas con `revertir_factura_compra_interna`).
async fn insertar_items_factura_interna(
    tx: &libsql::Transaction,
    factura_id: &str,
    proveedor_id: &str,
    fecha_hora: &str,
    items: &[ItemFacturaCompraInput],
) -> Result<(), String> {
    for item in items {
        if item.es_nuevo {
            let categoria_id: Option<String> = match item
                .categoria_nombre
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(nombre) => {
                    let existente = tx
                        .query("SELECT id FROM categorias WHERE nombre = ?1", libsql::params![nombre.to_string()])
                        .await
                        .map_err(|e| e.to_string())?
                        .next()
                        .await
                        .map_err(|e| e.to_string())?;
                    match existente {
                        Some(f) => Some(f.get::<String>(0).map_err(|e| e.to_string())?),
                        None => {
                            let nueva_id = Uuid::new_v4().simple().to_string();
                            tx.execute(
                                "INSERT INTO categorias (id, nombre) VALUES (?1, ?2)",
                                libsql::params![nueva_id.clone(), nombre.to_string()],
                            )
                            .await
                            .map_err(|e| e.to_string())?;
                            Some(nueva_id)
                        }
                    }
                }
                None => None,
            };

            tx.execute(
                "INSERT INTO productos (id, codigo_barra, codigo_proveedor, nombre, categoria_id, costo_actual_usd, margen_porcentaje, precio_venta_bs, stock_actual, unidades_por_paquete)
                 VALUES (?1,?2,?3,?4,?5,0,?6,0,0,?7)",
                libsql::params![
                    item.producto_id.clone(),
                    item.codigo_barra.clone(),
                    item.codigo_proveedor.clone(),
                    item.nombre.clone(),
                    categoria_id,
                    item.margen_aplicado,
                    item.unidades_por_paquete,
                ],
            )
            .await
            // Red de seguridad por si dos PCs guardan casi al mismo tiempo
            // y el mismo código de barras pasa la validación de
            // validar_codigos_barra_nuevos en ambas antes de que cualquiera
            // termine de insertar — normalmente ya no debería llegar acá
            // con un error de código repetido, pero si pasa, que diga el
            // producto en vez del error crudo de SQLite.
            .map_err(|e| {
                let cruda = e.to_string();
                if cruda.contains("UNIQUE constraint failed: productos.codigo_barra") {
                    format!("\"{}\" tiene un código de barras que ya existe en el catálogo (lo guardó otra PC justo ahora) — vuelve a intentar.", item.nombre)
                } else {
                    cruda
                }
            })?;
        }

        tx.execute(
            "INSERT INTO items_factura_compra (id, factura_compra_id, producto_id, cantidad, costo_unitario_usd, margen_aplicado, precio_venta_calculado, cajas, unidad_suelta, unidades_por_paquete, aplica_iva, tasa_iva_aplicada, aplica_descuento, descuento_aplicado)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            libsql::params![
                factura_id.to_string(),
                item.producto_id.clone(),
                item.cantidad_total,
                item.costo_unitario_usd,
                item.margen_aplicado,
                item.precio_venta_bs,
                item.cajas,
                item.unidad_suelta,
                item.unidades_por_paquete,
                item.aplica_iva,
                item.tasa_iva_aplicada,
                item.aplica_descuento,
                item.descuento_aplicado,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        // El costo/margen/precio vigente pasa a ser el promedio ponderado
        // ya confirmado en el frontend (costo_vigente_usd/margen_vigente/
        // precio_venta_vigente_bs) — de una vez, sin esperar a que se agote
        // el stock que ya había. `lotes_producto` (abajo) igual se sigue
        // llevando con el costo REAL de esta compra (costo_unitario_usd),
        // para el costeo de stock, el desglose y la reversión de facturas.
        tx.execute(
            "UPDATE productos
             SET costo_actual_usd = ?1,
                 margen_porcentaje = ?2,
                 precio_venta_bs = ?3,
                 stock_actual = stock_actual + ?5,
                 unidades_por_paquete = ?6,
                 codigo_proveedor = ?7,
                 activo = 1
             WHERE id = ?4",
            libsql::params![
                item.costo_vigente_usd,
                item.margen_vigente,
                item.precio_venta_vigente_bs,
                item.producto_id.clone(),
                item.cantidad_total,
                item.unidades_por_paquete,
                item.codigo_proveedor.clone(),
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        tx.execute(
            "INSERT INTO lotes_producto (id, producto_id, costo_unitario_usd, margen_porcentaje, cantidad_inicial, cantidad_restante, factura_compra_id)
             VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3, ?4, ?4, ?5)",
            libsql::params![
                item.producto_id.clone(),
                item.costo_unitario_usd,
                item.margen_aplicado,
                item.cantidad_total,
                factura_id.to_string(),
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        tx.execute(
            "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, referencia, created_at)
             VALUES (lower(hex(randomblob(16))), ?1, 'ENTRADA', ?2, 'Compra a proveedor', ?3, ?4)",
            libsql::params![item.producto_id.clone(), item.cantidad_total, factura_id.to_string(), fecha_hora.to_string()],
        )
        .await
        .map_err(|e| e.to_string())?;

        // Recuerda el código de ESTE proveedor para este producto — un
        // mismo producto puede tener un código distinto por cada
        // proveedor al que se le compra, así que se guardan todos (no solo
        // el último) para reconocerlo la próxima vez sin duplicar.
        if let Some(codigo) = item.codigo_proveedor.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            tx.execute(
                "INSERT INTO codigos_proveedor_producto (id, producto_id, proveedor_id, codigo)
                 VALUES (lower(hex(randomblob(16))), ?1, ?2, ?3)
                 ON CONFLICT(proveedor_id, codigo) DO UPDATE SET producto_id = excluded.producto_id",
                libsql::params![item.producto_id.clone(), proveedor_id.to_string(), codigo.to_string()],
            )
            .await
            .map_err(|e| e.to_string())?;
        }
    }

    Ok(())
}

/// Guarda una factura de compra completa: cabecera, creación de
/// productos/categorías nuevas si hace falta, líneas de la factura,
/// actualización de costo/margen/precio/stock de cada producto y su
/// movimiento de inventario — todo en una sola transacción atómica, igual
/// que confirmar_venta.
#[tauri::command]
pub async fn guardar_factura_compra(
    app: tauri::AppHandle,
    input: FacturaCompraInput,
) -> Result<FacturaCompraOutput, String> {
    if input.items.is_empty() {
        return Err("Agrega al menos un producto a la factura.".to_string());
    }

    let mut monto_total_usd = 0.0;
    for item in &input.items {
        if item.cantidad_total <= 0.0 {
            return Err(format!("\"{}\" tiene una cantidad inválida.", item.nombre));
        }
        monto_total_usd += item.costo_unitario_usd * item.cantidad_total;
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    let ya_existe_numero = tx
        .query(
            "SELECT 1 FROM facturas_compra WHERE proveedor_id = ?1 AND numero_factura = ?2",
            libsql::params![input.proveedor_id.clone(), input.numero_factura.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if ya_existe_numero.is_some() {
        return Err(format!(
            "Ya existe una factura con el número \"{}\" para este proveedor.",
            input.numero_factura
        ));
    }

    validar_codigos_barra_nuevos(&tx, &input.items).await?;

    tx.execute(
        "INSERT INTO facturas_compra (id, proveedor_id, numero_factura, fecha, moneda, tasa_cambio_dia, monto_total_usd)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        libsql::params![
            input.id.clone(),
            input.proveedor_id.clone(),
            input.numero_factura.clone(),
            input.fecha_hora.clone(),
            input.moneda.clone(),
            input.tasa_cambio_dia,
            monto_total_usd,
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    insertar_items_factura_interna(&tx, &input.id, &input.proveedor_id, &input.fecha_hora, &input.items).await?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(FacturaCompraOutput { monto_total_usd })
}

/// Si devuelve `Some(motivo)`, la factura NO se puede editar ni eliminar
/// (ya se vendió algo de su stock, o ya tiene pagos al proveedor
/// registrados) — en ese caso, la corrección segura es un ajuste de stock
/// manual (Movimientos), no reescribir historia ya en movimiento.
async fn factura_compra_bloqueo(tx: &libsql::Transaction, factura_id: &str) -> Result<Option<String>, String> {
    let fila = tx
        .query(
            "SELECT monto_pagado_usd FROM facturas_compra WHERE id = ?1",
            libsql::params![factura_id.to_string()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    let Some(fila) = fila else {
        return Ok(Some("La factura no existe.".to_string()));
    };
    let monto_pagado: f64 = fila.get(0).map_err(|e| e.to_string())?;
    if monto_pagado > 0.0001 {
        return Ok(Some(
            "Esta factura ya tiene pagos registrados al proveedor — no se puede editar ni eliminar.".to_string(),
        ));
    }

    // La nota pudo consumir un lote más viejo, así que revisar los lotes de
    // esta factura no basta: revertirla descontaría de nuevo lo ya devuelto.
    let tiene_nota_credito = tx
        .query(
            "SELECT 1 FROM notas_credito_compra WHERE factura_compra_id = ?1 LIMIT 1",
            libsql::params![factura_id.to_string()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if tiene_nota_credito.is_some() {
        return Ok(Some(
            "Esta factura tiene una nota de crédito registrada — no se puede editar ni eliminar.".to_string(),
        ));
    }

    let vendido: i64 = tx
        .query(
            "SELECT COUNT(*) FROM lotes_producto
             WHERE factura_compra_id = ?1 AND cantidad_restante < cantidad_inicial - 0.0001",
            libsql::params![factura_id.to_string()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?
        .map(|f| f.get::<i64>(0).unwrap_or(0))
        .unwrap_or(0);
    if vendido > 0 {
        return Ok(Some(
            "Ya se vendió stock que llegó con esta factura — no se puede editar ni eliminar. Usa un ajuste de stock (pestaña Movimientos) para corregirlo.".to_string(),
        ));
    }

    Ok(None)
}

/// Deshace por completo el efecto de una factura de compra sobre el
/// inventario: descuenta de `productos.stock_actual` lo que había sumado,
/// borra sus lotes y sus movimientos de ENTRADA, y borra sus líneas —
/// dejando la cabecera de `facturas_compra` intacta para que
/// `editar_factura_compra` la reutilice, o lista para borrarla en
/// `eliminar_factura_compra`. Solo se llama tras confirmar con
/// `factura_compra_bloqueo` que nada de esto se vendió ni se pagó todavía.
async fn revertir_factura_compra_interna(tx: &libsql::Transaction, factura_id: &str) -> Result<(), String> {
    let mut filas = tx
        .query(
            "SELECT producto_id, cantidad FROM items_factura_compra WHERE factura_compra_id = ?1",
            libsql::params![factura_id.to_string()],
        )
        .await
        .map_err(|e| e.to_string())?;

    let mut productos_afectados: Vec<String> = Vec::new();
    while let Some(fila) = filas.next().await.map_err(|e| e.to_string())? {
        let producto_id: String = fila.get(0).map_err(|e| e.to_string())?;
        let cantidad: f64 = fila.get(1).map_err(|e| e.to_string())?;

        tx.execute(
            "UPDATE productos SET stock_actual = stock_actual - ?1 WHERE id = ?2",
            libsql::params![cantidad, producto_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?;

        productos_afectados.push(producto_id);
    }
    drop(filas);

    tx.execute(
        "DELETE FROM lotes_producto WHERE factura_compra_id = ?1",
        libsql::params![factura_id.to_string()],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.execute(
        "DELETE FROM movimientos_inventario WHERE referencia = ?1 AND tipo = 'ENTRADA'",
        libsql::params![factura_id.to_string()],
    )
    .await
    .map_err(|e| e.to_string())?;

    tx.execute(
        "DELETE FROM items_factura_compra WHERE factura_compra_id = ?1",
        libsql::params![factura_id.to_string()],
    )
    .await
    .map_err(|e| e.to_string())?;

    for producto_id in productos_afectados {
        actualizar_costo_vigente(tx, &producto_id).await?;
    }

    Ok(())
}

/// Elimina por completo una factura de compra — solo si todavía no se
/// vendió nada de lo que trajo ni se le pagó nada al proveedor (ver
/// factura_compra_bloqueo). El stock que había sumado se resta de nuevo.
#[tauri::command]
pub async fn eliminar_factura_compra(app: tauri::AppHandle, factura_id: String) -> Result<(), String> {
    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    if let Some(motivo) = factura_compra_bloqueo(&tx, &factura_id).await? {
        return Err(motivo);
    }

    revertir_factura_compra_interna(&tx, &factura_id).await?;

    tx.execute("DELETE FROM facturas_compra WHERE id = ?1", libsql::params![factura_id.clone()])
        .await
        .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Reemplaza cabecera y líneas de una factura de compra existente — solo
/// si todavía es elegible (ver factura_compra_bloqueo). Por debajo es
/// "deshacer todo y volver a cargar", en una sola transacción atómica, para
/// no arrastrar lotes/movimientos inconsistentes de la versión vieja.
#[tauri::command]
pub async fn editar_factura_compra(
    app: tauri::AppHandle,
    factura_id: String,
    input: FacturaCompraInput,
) -> Result<FacturaCompraOutput, String> {
    if input.items.is_empty() {
        return Err("Agrega al menos un producto a la factura.".to_string());
    }
    let mut monto_total_usd = 0.0;
    for item in &input.items {
        if item.cantidad_total <= 0.0 {
            return Err(format!("\"{}\" tiene una cantidad inválida.", item.nombre));
        }
        monto_total_usd += item.costo_unitario_usd * item.cantidad_total;
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    if let Some(motivo) = factura_compra_bloqueo(&tx, &factura_id).await? {
        return Err(motivo);
    }

    let ya_existe_numero = tx
        .query(
            "SELECT 1 FROM facturas_compra WHERE proveedor_id = ?1 AND numero_factura = ?2 AND id != ?3",
            libsql::params![input.proveedor_id.clone(), input.numero_factura.clone(), factura_id.clone()],
        )
        .await
        .map_err(|e| e.to_string())?
        .next()
        .await
        .map_err(|e| e.to_string())?;
    if ya_existe_numero.is_some() {
        return Err(format!(
            "Ya existe otra factura con el número \"{}\" para este proveedor.",
            input.numero_factura
        ));
    }

    validar_codigos_barra_nuevos(&tx, &input.items).await?;

    revertir_factura_compra_interna(&tx, &factura_id).await?;

    tx.execute(
        "UPDATE facturas_compra
         SET proveedor_id = ?1, numero_factura = ?2, fecha = ?3, moneda = ?4, tasa_cambio_dia = ?5, monto_total_usd = ?6
         WHERE id = ?7",
        libsql::params![
            input.proveedor_id.clone(),
            input.numero_factura.clone(),
            input.fecha_hora.clone(),
            input.moneda.clone(),
            input.tasa_cambio_dia,
            monto_total_usd,
            factura_id.clone(),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    insertar_items_factura_interna(&tx, &factura_id, &input.proveedor_id, &input.fecha_hora, &input.items).await?;

    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(FacturaCompraOutput { monto_total_usd })
}

// Importación masiva desde Excel (ver ImportarProductosExcel.tsx). El
// parseo del archivo, el reconocimiento de encabezados y la resolución de
// precio/margen pasan por el frontend (ahí vive también la vista previa,
// que tiene que mostrar EXACTAMENTE lo que se va a guardar) — este comando
// solo recibe filas ya resueltas y hace el trabajo mecánico de guardarlas,
// igual que agregarProducto() hace a mano por cada producto en
// Inventario.tsx, pero las miles de filas en UNA sola transacción en vez
// de un viaje a Turso por fila. Todo o nada: si algo falla a mitad (ej. un
// código repetido que se coló), no queda ningún producto a medias. Sin
// conexión, conexion() falla con un error claro — no se encola en el
// outbox de offline.rs, a propósito (importar miles de productos desde
// una cola local sería arriesgarse a perderlos si la cola se corrompe).
#[derive(Debug, Deserialize)]
pub struct ItemImportarProductoInput {
    pub codigo_barra: String,
    pub nombre: String,
    #[serde(default)]
    pub categoria_nombre: Option<String>,
    pub costo_actual_usd: f64,
    pub margen_porcentaje: f64,
    pub precio_venta_bs: f64,
    pub stock_actual: f64,
    #[serde(default)]
    pub stock_minimo: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct ImportarProductosInput {
    pub items: Vec<ItemImportarProductoInput>,
}

#[derive(Debug, Serialize)]
pub struct ImportarProductosOutput {
    pub creados: i64,
}

#[tauri::command]
pub async fn importar_productos(app: tauri::AppHandle, input: ImportarProductosInput) -> Result<ImportarProductosOutput, String> {
    if input.items.is_empty() {
        return Err("No hay productos para importar.".to_string());
    }

    let conn = conexion(&app).await?;
    let tx = conn.transaction().await.map_err(|e| e.to_string())?;

    // Categorías existentes, por nombre en minúsculas — para no crear una
    // categoría duplicada ni consultar la base una vez por fila. Si el
    // Excel trae una categoría nueva, se crea la PRIMERA vez que aparece y
    // las demás filas con el mismo nombre reutilizan ese id desde el mapa.
    let mut categorias: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    {
        let mut filas_cat = tx.query("SELECT id, nombre FROM categorias", ()).await.map_err(|e| e.to_string())?;
        while let Some(fila) = filas_cat.next().await.map_err(|e| e.to_string())? {
            let id: String = fila.get(0).map_err(|e| e.to_string())?;
            let nombre: String = fila.get(1).map_err(|e| e.to_string())?;
            categorias.insert(nombre.to_lowercase(), id);
        }
    }

    let fecha_hora = ahora_venezuela();
    let mut creados = 0_i64;

    for item in &input.items {
        let categoria_id: Option<String> = match &item.categoria_nombre {
            Some(nombre) if !nombre.trim().is_empty() => {
                let clave = nombre.trim().to_lowercase();
                if let Some(id) = categorias.get(&clave) {
                    Some(id.clone())
                } else {
                    let nuevo_id = Uuid::new_v4().to_string();
                    tx.execute(
                        "INSERT INTO categorias (id, nombre) VALUES (?1, ?2)",
                        libsql::params![nuevo_id.clone(), nombre.trim().to_string()],
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                    categorias.insert(clave, nuevo_id.clone());
                    Some(nuevo_id)
                }
            }
            _ => None,
        };

        let producto_id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO productos (id, codigo_barra, nombre, categoria_id, costo_actual_usd, margen_porcentaje, precio_venta_bs, stock_actual, stock_minimo)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8, COALESCE(?9, 5))",
            libsql::params![
                producto_id.clone(),
                item.codigo_barra.clone(),
                item.nombre.clone(),
                categoria_id,
                item.costo_actual_usd,
                item.margen_porcentaje,
                item.precio_venta_bs,
                item.stock_actual,
                item.stock_minimo,
            ],
        )
        .await
        .map_err(|e| format!("No se pudo crear \"{}\" (código \"{}\" repetido): {e}", item.nombre, item.codigo_barra))?;

        if item.stock_actual > 0.0 {
            tx.execute(
                "INSERT INTO movimientos_inventario (id, producto_id, tipo, cantidad, motivo, created_at)
                 VALUES (?1,?2,'ENTRADA',?3,'Inventario inicial (importado)',?4)",
                libsql::params![Uuid::new_v4().to_string(), producto_id, item.stock_actual, fecha_hora.clone()],
            )
            .await
            .map_err(|e| e.to_string())?;
        }

        creados += 1;
    }

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(ImportarProductosOutput { creados })
}

#[cfg(test)]
mod tests_nota_credito {
    use super::*;

    async fn base_de_prueba() -> (libsql::Database, libsql::Connection, std::path::PathBuf) {
        let ruta = std::env::temp_dir().join(format!("kaxa-prueba-{}.db", Uuid::new_v4()));
        let base = libsql::Builder::new_local(&ruta).build().await.unwrap();
        let conn = base.connect().unwrap();
        db::ejecutar_migraciones(&conn).await.unwrap();
        // Turso aplica las llaves foráneas; la prueba debe hacer lo mismo.
        conn.execute("PRAGMA foreign_keys = ON", ()).await.unwrap();
        conn.execute_batch(
            "INSERT INTO proveedores (id, nombre, rif) VALUES ('prov', 'Proveedor', 'J-1');
             INSERT INTO productos (id, codigo_barra, nombre, stock_actual) VALUES ('p1', '111', 'Harina', 10);
             INSERT INTO facturas_compra (id, proveedor_id, numero_factura, tasa_cambio_dia, monto_total_usd, monto_pagado_usd, estado)
               VALUES ('f1', 'prov', 'F-1', 40, 20, 0, 'PENDIENTE');
             INSERT INTO items_factura_compra (id, factura_compra_id, producto_id, cantidad, costo_unitario_usd, margen_aplicado, precio_venta_calculado)
               VALUES ('i1', 'f1', 'p1', 10, 2, 30, 2.6);
             INSERT INTO lotes_producto (id, producto_id, costo_unitario_usd, margen_porcentaje, cantidad_inicial, cantidad_restante, factura_compra_id)
               VALUES ('l1', 'p1', 2, 30, 10, 10, 'f1');",
        )
        .await
        .unwrap();
        (base, conn, ruta)
    }

    fn nota(id: &str, cantidad: f64) -> RegistrarNotaCreditoCompraInput {
        RegistrarNotaCreditoCompraInput {
            id: id.to_string(),
            factura_compra_id: "f1".to_string(),
            items: vec![ItemNotaCreditoCompraInput { producto_id: "p1".to_string(), cantidad, costo_unitario_usd: None }],
            motivo: "Mercancía dañada".to_string(),
            fecha_hora: "2026-11-06 10:00:00".to_string(),
        }
    }

    async fn numero(conn: &libsql::Connection, sql: &str) -> f64 {
        let fila = conn.query(sql, ()).await.unwrap().next().await.unwrap().unwrap();
        match fila.get_value(0).unwrap() {
            libsql::Value::Integer(n) => n as f64,
            libsql::Value::Real(n) => n,
            otro => panic!("no es un número: {otro:?}"),
        }
    }

    fn correr<F: std::future::Future<Output = ()>>(prueba: F) {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(prueba);
    }

    #[test]
    fn la_nota_rebaja_stock_y_factura_y_guarda_sus_productos() {
        correr(async {
            let (_base, conn, ruta) = base_de_prueba().await;

            registrar_nota_credito_compra_interna(&conn, &nota("n1", 3.0)).await.unwrap();

            assert_eq!(numero(&conn, "SELECT stock_actual FROM productos WHERE id = 'p1'").await, 7.0);
            assert_eq!(numero(&conn, "SELECT cantidad_restante FROM lotes_producto WHERE id = 'l1'").await, 7.0);
            assert_eq!(numero(&conn, "SELECT monto_total_usd FROM facturas_compra WHERE id = 'f1'").await, 14.0);
            assert_eq!(numero(&conn, "SELECT monto_total_usd FROM notas_credito_compra WHERE id = 'n1'").await, 6.0);
            assert_eq!(numero(&conn, "SELECT cantidad FROM items_nota_credito_compra WHERE nota_credito_id = 'n1'").await, 3.0);
            assert_eq!(numero(&conn, "SELECT COUNT(*) FROM movimientos_inventario WHERE referencia = 'n1' AND tipo = 'SALIDA'").await, 1.0);

            // Reintento con el mismo id: no vuelve a descontar.
            registrar_nota_credito_compra_interna(&conn, &nota("n1", 3.0)).await.unwrap();
            assert_eq!(numero(&conn, "SELECT stock_actual FROM productos WHERE id = 'p1'").await, 7.0);

            drop(conn);
            let _ = std::fs::remove_file(ruta);
        });
    }

    fn nota_con_producto_ajeno(id: &str, costo: Option<f64>) -> RegistrarNotaCreditoCompraInput {
        RegistrarNotaCreditoCompraInput {
            items: vec![ItemNotaCreditoCompraInput {
                producto_id: "p2".to_string(),
                cantidad: 2.0,
                costo_unitario_usd: costo,
            }],
            ..nota(id, 0.0)
        }
    }

    #[test]
    fn la_nota_acepta_un_producto_que_no_esta_en_la_factura() {
        correr(async {
            let (_base, conn, ruta) = base_de_prueba().await;
            conn.execute_batch(
                "INSERT INTO productos (id, codigo_barra, nombre, stock_actual) VALUES ('p2', '222', 'Pan', 5);
                 INSERT INTO lotes_producto (id, producto_id, costo_unitario_usd, margen_porcentaje, cantidad_inicial, cantidad_restante)
                   VALUES ('l2', 'p2', 1.5, 30, 5, 5);",
            )
            .await
            .unwrap();

            registrar_nota_credito_compra_interna(&conn, &nota_con_producto_ajeno("n4", Some(1.5))).await.unwrap();

            assert_eq!(numero(&conn, "SELECT stock_actual FROM productos WHERE id = 'p2'").await, 3.0);
            assert_eq!(numero(&conn, "SELECT cantidad_restante FROM lotes_producto WHERE id = 'l2'").await, 3.0);
            assert_eq!(numero(&conn, "SELECT monto_total_usd FROM facturas_compra WHERE id = 'f1'").await, 17.0);
            assert_eq!(numero(&conn, "SELECT costo_unitario_usd FROM items_nota_credito_compra WHERE nota_credito_id = 'n4'").await, 1.5);

            drop(conn);
            let _ = std::fs::remove_file(ruta);
        });
    }

    #[test]
    fn el_costo_indicado_manda_y_sin_el_se_usa_el_de_la_factura() {
        correr(async {
            let (_base, conn, ruta) = base_de_prueba().await;
            conn.execute("INSERT INTO productos (id, codigo_barra, nombre, stock_actual) VALUES ('p2', '222', 'Pan', 5)", ())
                .await
                .unwrap();

            for costo in [None, Some(0.0), Some(-1.0), Some(f64::NAN)] {
                assert!(registrar_nota_credito_compra_interna(&conn, &nota_con_producto_ajeno("n5", costo)).await.is_err());
            }
            assert_eq!(numero(&conn, "SELECT stock_actual FROM productos WHERE id = 'p2'").await, 5.0);

            let mut costo_invalido = nota("n6", 1.0);
            costo_invalido.items[0].costo_unitario_usd = Some(0.0);
            assert!(registrar_nota_credito_compra_interna(&conn, &costo_invalido).await.is_err());

            // Sin costo indicado: el de la factura (2).
            registrar_nota_credito_compra_interna(&conn, &nota("n7", 1.0)).await.unwrap();
            assert_eq!(numero(&conn, "SELECT monto_total_usd FROM notas_credito_compra WHERE id = 'n7'").await, 2.0);

            // Con costo indicado: ese, tanto en la nota como en la factura.
            let mut con_costo = nota("n8", 1.0);
            con_costo.items[0].costo_unitario_usd = Some(1.25);
            registrar_nota_credito_compra_interna(&conn, &con_costo).await.unwrap();
            assert_eq!(numero(&conn, "SELECT monto_total_usd FROM notas_credito_compra WHERE id = 'n8'").await, 1.25);
            assert_eq!(numero(&conn, "SELECT costo_unitario_usd FROM items_nota_credito_compra WHERE nota_credito_id = 'n8'").await, 1.25);
            assert_eq!(numero(&conn, "SELECT monto_total_usd FROM facturas_compra WHERE id = 'f1'").await, 16.75);

            drop(conn);
            let _ = std::fs::remove_file(ruta);
        });
    }

    #[test]
    fn la_factura_con_nota_no_se_puede_editar_ni_eliminar() {
        correr(async {
            let (_base, conn, ruta) = base_de_prueba().await;
            // Lote más viejo: la nota lo consume y el de la factura queda intacto.
            conn.execute(
                "INSERT INTO lotes_producto (id, producto_id, costo_unitario_usd, margen_porcentaje, cantidad_inicial, cantidad_restante, creado_at)
                 VALUES ('viejo', 'p1', 1, 30, 5, 5, '2000-01-01 00:00:00')",
                (),
            )
            .await
            .unwrap();

            registrar_nota_credito_compra_interna(&conn, &nota("n3", 3.0)).await.unwrap();
            assert_eq!(numero(&conn, "SELECT cantidad_restante FROM lotes_producto WHERE id = 'l1'").await, 10.0);

            let tx = conn.transaction().await.unwrap();
            let bloqueo = factura_compra_bloqueo(&tx, "f1").await.unwrap();
            assert!(bloqueo.unwrap().contains("nota de crédito"));
            drop(tx);

            drop(conn);
            let _ = std::fs::remove_file(ruta);
        });
    }

    #[test]
    fn la_nota_rechazada_no_deja_cambios() {
        correr(async {
            let (_base, conn, ruta) = base_de_prueba().await;
            conn.execute("UPDATE facturas_compra SET monto_pagado_usd = 19 WHERE id = 'f1'", ()).await.unwrap();

            // Bajaría la factura a 14, por debajo de lo pagado.
            assert!(registrar_nota_credito_compra_interna(&conn, &nota("n2", 3.0)).await.is_err());

            assert_eq!(numero(&conn, "SELECT stock_actual FROM productos WHERE id = 'p1'").await, 10.0);
            assert_eq!(numero(&conn, "SELECT cantidad_restante FROM lotes_producto WHERE id = 'l1'").await, 10.0);
            assert_eq!(numero(&conn, "SELECT monto_total_usd FROM facturas_compra WHERE id = 'f1'").await, 20.0);
            assert_eq!(numero(&conn, "SELECT COUNT(*) FROM notas_credito_compra").await, 0.0);
            assert_eq!(numero(&conn, "SELECT COUNT(*) FROM movimientos_inventario WHERE referencia = 'n2'").await, 0.0);

            drop(conn);
            let _ = std::fs::remove_file(ruta);
        });
    }
}
