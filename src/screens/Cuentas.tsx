import { Fragment, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getDb } from "../db";
import {
  ClienteDeudor,
  ConfigRow,
  FacturaPendiente,
  FacturaVentaItemDetalle,
  FacturaVentaItemEditable,
  FacturaVentaPagoDetalle,
  METODOS_PAGO,
  ProveedorDeudor,
  Repartidor,
  VentaCredito,
} from "../types";
import EditorItemsVenta from "./EditorItemsVenta";
import { normalizarTexto, sqlSinAcentos } from "../busqueda";
import { fechaHoraVenezuela } from "../fecha";
import { monedaDeMetodo } from "../precios";
import { exportarDatos, FormatoExport } from "../exportarExcel";
import { BotonExportar } from "../BotonExportar";

const EPS = 0.01;
// Comisión de delivery: $0.10 por cada producto entregado (por WhatsApp o
// por la app), pagada cada 15 y último de mes.
const COMISION_USD_POR_PRODUCTO = 0.1;
// Producto placeholder que se usaba ANTES para simular la comisión a mano
// (ver Venta.tsx) — se sigue excluyendo del conteo de productos igual que
// en Estadisticas.tsx, por si queda alguno agregado por costumbre.
const PRODUCTO_DELIVERY_ID = "f195fbac-103d-48fa-a27a-28371fba7745";

// Análisis de vencimiento de cuentas por pagar: cuántos días pasaron
// desde que se creó la factura del proveedor, para saber cuáles llevan
// más tiempo sin pagarse.
function diasTranscurridos(fecha: string): number {
  const inicio = new Date(fecha).getTime();
  return Math.max(0, Math.floor((Date.now() - inicio) / 86_400_000));
}

function colorVencimiento(dias: number): string {
  if (dias > 30) return "var(--danger-text)"; // vencida hace rato
  if (dias > 15) return "var(--warn-text)"; // se está poniendo vieja
  return "var(--text-secondary)";
}

// Reemplaza a window.confirm(), que en algunos equipos no se llega a
// mostrar dentro del WebView de Tauri (el usuario reportó que la
// "ventana emergente" del abono no aparecía) — esta sí vive en el DOM
// de la app, así que siempre se ve.
function ConfirmacionModal({
  mensaje,
  onConfirmar,
  onCancelar,
  textoConfirmar = "Sí, confirmar",
}: {
  mensaje: string;
  onConfirmar: () => void;
  onCancelar: () => void;
  textoConfirmar?: string;
}) {
  return (
    <div className="modal-fondo" onMouseDown={onCancelar}>
      <div className="modal-caja" onMouseDown={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
        <p style={{ marginTop: 0 }}>{mensaje}</p>
        <div className="form-row" style={{ justifyContent: "flex-end" }}>
          <button className="link-btn" onClick={onCancelar}>
            cancelar
          </button>
          <button onClick={onConfirmar}>{textoConfirmar}</button>
        </div>
      </div>
    </div>
  );
}

function CuentasPorCobrar({ config, esAdmin }: { config: ConfigRow; esAdmin: boolean }) {
  const [clientes, setClientes] = useState<ClienteDeudor[]>([]);
  const [cedulaAbierta, setCedulaAbierta] = useState<string | null>(null);
  const [ventas, setVentas] = useState<VentaCredito[]>([]);
  // El abono se registra contra la DEUDA TOTAL del cliente (todas sus
  // ventas a crédito pendientes juntas), no contra un ticket puntual — el
  // sistema reparte el pago entre esas ventas, de la más vieja a la más
  // nueva, hasta agotar el monto (ver registrar_abono_cliente_total en
  // src-tauri/src/comandos.rs).
  const [clienteAbono, setClienteAbono] = useState<ClienteDeudor | null>(null);
  const [montoBs, setMontoBs] = useState("");
  const [tasaPago, setTasaPago] = useState(String(config.tasa_cambio_dia));
  // Si el admin cambia la tasa del día mientras esta pantalla está abierta,
  // que se refleje al instante en vez de quedarse con la tasa de cuando se
  // montó el componente.
  useEffect(() => {
    setTasaPago(String(config.tasa_cambio_dia));
  }, [config.tasa_cambio_dia]);
  const [metodo, setMetodo] = useState("EFECTIVO");
  const [mensaje, setMensaje] = useState<string | null>(null);

  const [ventaDetalleAbierta, setVentaDetalleAbierta] = useState<string | null>(null);
  const [itemsDetalle, setItemsDetalle] = useState<FacturaVentaItemDetalle[]>([]);
  const [itemsEditables, setItemsEditables] = useState<FacturaVentaItemEditable[]>([]);
  const [pagosDetalle, setPagosDetalle] = useState<FacturaVentaPagoDetalle[]>([]);
  const [ventaEditando, setVentaEditando] = useState<VentaCredito | null>(null);

  async function cargarDetalle(ventaId: string) {
    const db = await getDb();
    const items = await db.select<FacturaVentaItemDetalle[]>(
      `SELECT p.nombre as producto_nombre, vi.cantidad, vi.precio_unit_bs, vi.subtotal_bs
       FROM venta_items vi JOIN productos p ON p.id = vi.producto_id
       WHERE vi.venta_id = $1`,
      [ventaId]
    );
    setItemsDetalle(items);
    const itemsEd = await db.select<FacturaVentaItemEditable[]>(
      `SELECT vi.producto_id, p.nombre as producto_nombre, vi.cantidad, vi.precio_unit_bs
       FROM venta_items vi JOIN productos p ON p.id = vi.producto_id
       WHERE vi.venta_id = $1`,
      [ventaId]
    );
    setItemsEditables(itemsEd);
    const pagos = await db.select<FacturaVentaPagoDetalle[]>(
      "SELECT id, metodo, monto_bs, referencia, verificado_admin FROM pagos WHERE venta_id = $1",
      [ventaId]
    );
    setPagosDetalle(pagos);
  }

  async function toggleDetalle(v: VentaCredito) {
    setVentaEditando(null);
    if (ventaDetalleAbierta === v.id) {
      setVentaDetalleAbierta(null);
      setItemsDetalle([]);
      setItemsEditables([]);
      setPagosDetalle([]);
      return;
    }
    setVentaDetalleAbierta(v.id);
    await cargarDetalle(v.id);
  }

  async function cargarClientes() {
    const db = await getDb();
    const rows = await db.select<ClienteDeudor[]>(
      `SELECT v.cliente_nombre, v.cliente_cedula,
              SUM(v.monto_pendiente_usd) as total_pendiente_usd,
              COUNT(*) as num_ventas,
              COALESCE(MAX(c.es_empleado), 0) as es_empleado
       FROM ventas v
       LEFT JOIN clientes c ON c.cedula = v.cliente_cedula
       WHERE v.estado = 'CREDITO_PENDIENTE'
       GROUP BY v.cliente_cedula
       ORDER BY total_pendiente_usd DESC`
    );
    setClientes(rows);
  }

  useEffect(() => {
    cargarClientes();
  }, []);

  async function abrirCliente(cedula: string) {
    setVentaDetalleAbierta(null);
    setItemsDetalle([]);
    setItemsEditables([]);
    setPagosDetalle([]);
    setVentaEditando(null);
    if (cedulaAbierta === cedula) {
      setCedulaAbierta(null);
      setVentas([]);
      return;
    }
    setCedulaAbierta(cedula);
    const db = await getDb();
    const rows = await db.select<VentaCredito[]>(
      `SELECT id, numero_ticket, fecha_hora, total_bs, monto_pendiente_usd, tasa_cambio_dia
       FROM ventas WHERE cliente_cedula = $1 AND estado = 'CREDITO_PENDIENTE'
       ORDER BY fecha_hora`,
      [cedula]
    );
    setVentas(rows);
  }

  async function recargarVentasCliente(cedula: string) {
    const db = await getDb();
    const rows = await db.select<VentaCredito[]>(
      `SELECT id, numero_ticket, fecha_hora, total_bs, monto_pendiente_usd, tasa_cambio_dia
       FROM ventas WHERE cliente_cedula = $1 AND estado = 'CREDITO_PENDIENTE' ORDER BY fecha_hora`,
      [cedula]
    );
    setVentas(rows);
  }

  const abonoRef = useRef<HTMLDivElement>(null);

  function empezarAbono(c: ClienteDeudor) {
    setClienteAbono(c);
    setMontoBs("");
    setTasaPago(String(config.tasa_cambio_dia));
    setMensaje(null);
  }

  // La tarjeta de abono recién aparece en el DOM cuando clienteAbono deja
  // de ser null — hay que esperar a ese render (no alcanza con hacerlo
  // dentro del click) para que scrollIntoView encuentre el elemento.
  useEffect(() => {
    if (clienteAbono) abonoRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [clienteAbono]);

  const [confirmacionAbono, setConfirmacionAbono] = useState<{ usd: number; tasa: number; mensaje: string } | null>(
    null
  );

  function confirmarAbono() {
    if (!clienteAbono) return;
    const montoEscrito = Number(montoBs);
    const tasa = Number(tasaPago);
    if (!montoEscrito || montoEscrito <= 0) {
      setMensaje("El monto debe ser mayor a 0.");
      return;
    }
    if (!tasa || tasa <= 0) {
      setMensaje("La tasa del día debe ser mayor a 0.");
      return;
    }
    const monedaMetodo = monedaDeMetodo(metodo);
    const usd = monedaMetodo === "USD" ? montoEscrito : montoEscrito / tasa;
    if (usd > clienteAbono.total_pendiente_usd + EPS) {
      setMensaje(
        `Ese monto equivale a USD ${usd.toFixed(2)}, pero la deuda total es de solo USD ${clienteAbono.total_pendiente_usd.toFixed(2)}.`
      );
      return;
    }

    const montoTexto = monedaMetodo === "USD" ? `$${montoEscrito.toFixed(2)}` : `Bs ${montoEscrito.toFixed(2)}`;
    setConfirmacionAbono({
      usd,
      tasa,
      mensaje: `¿Registrar el abono de ${montoTexto} a ${clienteAbono.cliente_nombre}?`,
    });
  }

  async function ejecutarAbono() {
    if (!clienteAbono || !confirmacionAbono) return;
    const { usd, tasa } = confirmacionAbono;
    setConfirmacionAbono(null);
    try {
      // Se guarda en una sola transacción real en Rust (ver
      // src-tauri/src/comandos.rs) — el mismo problema que tenían las
      // "transacciones" hechas a mano desde acá (BEGIN/COMMIT sueltos
      // contra el pool de conexiones) causaba el error "cannot commit -
      // no transaction is active". El pago se reparte solo entre todas
      // las ventas pendientes del cliente, de la más vieja a la más nueva.
      await invoke("registrar_abono_cliente_total", {
        input: {
          cliente_cedula: clienteAbono.cliente_cedula,
          monto_usd: usd,
          tasa_cambio_dia: tasa,
          metodo,
        },
      });
    } catch (e) {
      setMensaje(`No se pudo registrar el abono: ${String(e)}`);
      return;
    }

    setClienteAbono(null);
    setMontoBs("");
    await cargarClientes();
    if (cedulaAbierta) await recargarVentasCliente(cedulaAbierta);
  }

  const totalGeneralUsd = clientes.reduce((acc, c) => acc + c.total_pendiente_usd, 0);

  async function exportarClientes(formato: FormatoExport) {
    await exportarDatos(formato, "cuentas_por_cobrar.xlsx", [
      {
        nombre: "Cuentas por cobrar",
        columnas: ["Cliente", "Cédula", "Ventas a crédito", "Saldo USD", "Saldo Bs (hoy)"],
        filas: clientes.map((c) => [
          c.cliente_nombre,
          c.cliente_cedula,
          c.num_ventas,
          c.total_pendiente_usd,
          c.total_pendiente_usd * config.tasa_cambio_dia,
        ]),
      },
    ]);
  }

  return (
    <div className="card">
      <h2>Clientes con saldo pendiente</h2>
      <p className="hint">
        El saldo en bolívares se calcula a la tasa del día de hoy ({config.tasa_cambio_dia.toFixed(2)}{" "}
        Bs/$) — cambia solo si cambias la tasa arriba, no la de cada venta.
      </p>
      <div className="totales" style={{ marginBottom: 12, justifyContent: "space-between" }}>
        <strong>
          Total pendiente de todos los clientes: USD {totalGeneralUsd.toFixed(2)}{" "}
          <span className="hint" style={{ margin: 0 }}>
            (Bs {(totalGeneralUsd * config.tasa_cambio_dia).toFixed(2)})
          </span>
        </strong>
        <BotonExportar onExportar={exportarClientes} disabled={clientes.length === 0} />
      </div>
      <table>
        <thead>
          <tr>
            <th>Cliente</th>
            <th>Cédula</th>
            <th>Ventas a crédito</th>
            <th>Saldo USD</th>
            <th>Saldo Bs (hoy)</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {clientes.map((c) => (
            <Fragment key={c.cliente_cedula}>
              <tr>
                <td>{c.cliente_nombre}</td>
                <td>{c.cliente_cedula}</td>
                <td>{c.num_ventas}</td>
                <td>{c.total_pendiente_usd.toFixed(2)}</td>
                <td>{(c.total_pendiente_usd * config.tasa_cambio_dia).toFixed(2)}</td>
                <td>
                  <button className="link-btn" onClick={() => abrirCliente(c.cliente_cedula)}>
                    {cedulaAbierta === c.cliente_cedula ? "ocultar" : "ver ventas"}
                  </button>{" "}
                  <button className="link-btn" onClick={() => empezarAbono(c)}>
                    registrar abono
                  </button>
                </td>
              </tr>
              {cedulaAbierta === c.cliente_cedula && (
                <tr>
                  <td colSpan={6}>
                    <table>
                      <thead>
                        <tr>
                          <th>Ticket</th>
                          <th>Fecha</th>
                          <th>Total Bs</th>
                          <th>Pendiente USD</th>
                          <th>Pendiente Bs (hoy)</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {ventas.map((v) => (
                          <Fragment key={v.id}>
                            <tr>
                              <td>{v.numero_ticket}</td>
                              <td>{new Date(v.fecha_hora).toLocaleDateString("es-VE")}</td>
                              <td>{v.total_bs.toFixed(2)}</td>
                              <td>{v.monto_pendiente_usd.toFixed(2)}</td>
                              <td>{(v.monto_pendiente_usd * config.tasa_cambio_dia).toFixed(2)}</td>
                              <td>
                                <button className="link-btn" onClick={() => toggleDetalle(v)}>
                                  {ventaDetalleAbierta === v.id ? "ocultar detalle" : "ver detalle"}
                                </button>
                              </td>
                            </tr>
                            {ventaDetalleAbierta === v.id && (
                              <tr>
                                <td colSpan={6}>
                                  <table>
                                    <thead>
                                      <tr>
                                        <th>Producto</th>
                                        <th>Cant.</th>
                                        <th>Precio USD</th>
                                        <th>Subtotal USD</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {itemsDetalle.map((it, i) => (
                                        <tr key={i}>
                                          <td>{it.producto_nombre}</td>
                                          <td>{it.cantidad}</td>
                                          <td>{(it.precio_unit_bs / v.tasa_cambio_dia).toFixed(2)}</td>
                                          <td>{(it.subtotal_bs / v.tasa_cambio_dia).toFixed(2)}</td>
                                        </tr>
                                      ))}
                                      {itemsDetalle.length === 0 && (
                                        <tr>
                                          <td colSpan={4} className="empty">
                                            Sin ítems.
                                          </td>
                                        </tr>
                                      )}
                                    </tbody>
                                  </table>
                                  <p className="hint" style={{ marginTop: 8 }}>
                                    Pagos ya recibidos:{" "}
                                    {pagosDetalle.length > 0
                                      ? pagosDetalle
                                          .map((p) => `${p.metodo.split("_").join(" ")} Bs ${p.monto_bs.toFixed(2)}`)
                                          .join(" · ")
                                      : "ninguno todavía"}
                                  </p>
                                  {esAdmin && ventaEditando?.id !== v.id && (
                                    <button type="button" className="link-btn" onClick={() => setVentaEditando(v)}>
                                      editar productos de esta venta
                                    </button>
                                  )}
                                  {esAdmin && ventaEditando?.id === v.id && (
                                    <EditorItemsVenta
                                      ventaId={v.id}
                                      itemsIniciales={itemsEditables}
                                      tasaCambioDia={v.tasa_cambio_dia}
                                      onGuardado={async () => {
                                        setVentaEditando(null);
                                        await cargarDetalle(v.id);
                                        await cargarClientes();
                                        if (cedulaAbierta) await recargarVentasCliente(cedulaAbierta);
                                      }}
                                      onCancelar={() => setVentaEditando(null)}
                                    />
                                  )}
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
          {clientes.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No hay créditos pendientes.
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {clienteAbono && (
        <div className="card" style={{ marginTop: 16 }} ref={abonoRef}>
          <h2>Abono de {clienteAbono.cliente_nombre}</h2>
          <p className="hint">
            Deuda total pendiente ({clienteAbono.num_ventas} venta{clienteAbono.num_ventas === 1 ? "" : "s"}
            ): USD {clienteAbono.total_pendiente_usd.toFixed(2)} (Bs{" "}
            {(clienteAbono.total_pendiente_usd * config.tasa_cambio_dia).toFixed(2)} a la tasa de hoy). Ingresa
            cuánto paga el cliente hoy y a qué tasa — el pago se aplica primero a la venta más antigua.
          </p>
          <div className="form-row">
            <input
              placeholder={monedaDeMetodo(metodo) === "USD" ? "Monto $" : "Monto Bs"}
              type="number"
              step="0.01"
              value={montoBs}
              onChange={(e) => setMontoBs(e.target.value)}
            />
            <input placeholder="Tasa del día" type="number" step="0.01" value={tasaPago} onChange={(e) => setTasaPago(e.target.value)} />
            <select value={metodo} onChange={(e) => setMetodo(e.target.value)}>
              <option value="PUNTO_VENTA">Punto de venta</option>
              <option value="BIOPAGO">Biopago</option>
              <option value="PAGO_MOVIL">Pago móvil</option>
              <option value="EFECTIVO">Efectivo</option>
              <option value="DIVISAS">Divisas</option>
              <option value="TRANSFERENCIA">Transferencia</option>
              {esAdmin && !!clienteAbono?.es_empleado && (
                <option value="DESCUENTO_NOMINA">Descuento de nómina</option>
              )}
            </select>
            <button onClick={confirmarAbono}>Confirmar abono</button>
            <button className="link-btn" onClick={() => setClienteAbono(null)}>
              cancelar
            </button>
          </div>
          {mensaje && <p className="error">{mensaje}</p>}
        </div>
      )}
      {confirmacionAbono && (
        <ConfirmacionModal
          mensaje={confirmacionAbono.mensaje}
          onConfirmar={ejecutarAbono}
          onCancelar={() => setConfirmacionAbono(null)}
          textoConfirmar="Sí, registrar"
        />
      )}
    </div>
  );
}

function CuentasPorPagar({ config }: { config: ConfigRow }) {
  const [proveedores, setProveedores] = useState<ProveedorDeudor[]>([]);
  const [proveedorAbierto, setProveedorAbierto] = useState<string | null>(null);
  const [facturas, setFacturas] = useState<FacturaPendiente[]>([]);
  const [facturaAbono, setFacturaAbono] = useState<FacturaPendiente | null>(null);
  const [montoBs, setMontoBs] = useState("");
  const [tasaPago, setTasaPago] = useState(String(config.tasa_cambio_dia));
  // Igual que en CuentasPorCobrar: que la tasa se actualice al instante si
  // cambia mientras la pantalla ya está abierta.
  useEffect(() => {
    setTasaPago(String(config.tasa_cambio_dia));
  }, [config.tasa_cambio_dia]);
  const [metodo, setMetodo] = useState("EFECTIVO");
  const [referencia, setReferencia] = useState("");
  const [mensaje, setMensaje] = useState<string | null>(null);

  // Ajustar el total de una factura ya creada — para cuando lo que
  // realmente hay que pagarle al proveedor cambió (producto devuelto,
  // descuento de último momento) y ya no coincide con el total original.
  const [facturaAjuste, setFacturaAjuste] = useState<FacturaPendiente | null>(null);
  const [nuevoMontoAjuste, setNuevoMontoAjuste] = useState("");
  const [motivoAjuste, setMotivoAjuste] = useState("");
  const [mensajeAjuste, setMensajeAjuste] = useState<string | null>(null);

  // Nota de crédito: a diferencia de "ajustar monto" (que solo corrige el
  // total a mano), esto devuelve mercancía de verdad — rebaja el stock de
  // cada producto elegido y de ahí calcula sola cuánto baja la factura. Propone
  // el costo de ESA factura (no el de hoy), y se puede corregir para que
  // coincida con la nota del proveedor.
  const [facturaNotaCredito, setFacturaNotaCredito] = useState<FacturaPendiente | null>(null);
  const [itemsFacturaCredito, setItemsFacturaCredito] = useState<
    { producto_id: string; producto_nombre: string; costo_unitario_usd: number; cantidad_comprada: number }[]
  >([]);
  const [cantidadesCredito, setCantidadesCredito] = useState<Record<string, string>>({});
  const [costosEditadosCredito, setCostosEditadosCredito] = useState<Record<string, string>>({});
  // Productos que no están en la factura.
  const [productosAgregadosCredito, setProductosAgregadosCredito] = useState<
    { producto_id: string; producto_nombre: string; stock_actual: number; costo: string }[]
  >([]);
  const [busquedaCredito, setBusquedaCredito] = useState("");
  const [resultadosCredito, setResultadosCredito] = useState<
    { id: string; nombre: string; codigo_barra: string; stock_actual: number }[]
  >([]);
  const ultimaBusquedaCredito = useRef(0);
  const [motivoNotaCredito, setMotivoNotaCredito] = useState("");
  const [mensajeNotaCredito, setMensajeNotaCredito] = useState<string | null>(null);
  const [guardandoNotaCredito, setGuardandoNotaCredito] = useState(false);

  async function cargarProveedores() {
    const db = await getDb();
    const rows = await db.select<ProveedorDeudor[]>(
      `SELECT pr.id as proveedor_id, pr.nombre as proveedor_nombre,
              SUM(fc.monto_total_usd - fc.monto_pagado_usd) as total_pendiente_usd,
              COUNT(*) as num_facturas
       FROM facturas_compra fc
       JOIN proveedores pr ON pr.id = fc.proveedor_id
       WHERE fc.estado != 'PAGADA'
       GROUP BY pr.id
       ORDER BY total_pendiente_usd DESC`
    );
    setProveedores(rows);
  }

  useEffect(() => {
    cargarProveedores();
  }, []);

  async function abrirProveedor(id: string) {
    if (proveedorAbierto === id) {
      setProveedorAbierto(null);
      setFacturas([]);
      return;
    }
    setProveedorAbierto(id);
    const db = await getDb();
    const rows = await db.select<FacturaPendiente[]>(
      `SELECT id, numero_factura, fecha, moneda, tasa_cambio_dia, monto_total_usd, monto_pagado_usd, estado
       FROM facturas_compra WHERE proveedor_id = $1 AND estado != 'PAGADA'
       ORDER BY fecha`,
      [id]
    );
    setFacturas(rows);
  }

  function empezarAbono(f: FacturaPendiente) {
    setFacturaAbono(f);
    setMontoBs("");
    setTasaPago(String(config.tasa_cambio_dia));
    setReferencia("");
    setMensaje(null);
  }

  const [confirmacionAbono, setConfirmacionAbono] = useState<{ usd: number; tasa: number; mensaje: string } | null>(
    null
  );

  function confirmarAbono() {
    if (!facturaAbono) return;
    const montoEscrito = Number(montoBs);
    const tasa = Number(tasaPago);
    const saldoUsd = facturaAbono.monto_total_usd - facturaAbono.monto_pagado_usd;
    if (!montoEscrito || montoEscrito <= 0) {
      setMensaje("El monto debe ser mayor a 0.");
      return;
    }
    if (!tasa || tasa <= 0) {
      setMensaje("La tasa del día debe ser mayor a 0.");
      return;
    }
    const monedaMetodo = monedaDeMetodo(metodo);
    const usd = monedaMetodo === "USD" ? montoEscrito : montoEscrito / tasa;
    if (usd > saldoUsd + EPS) {
      setMensaje(`Ese monto equivale a USD ${usd.toFixed(2)}, pero el saldo es de solo USD ${saldoUsd.toFixed(2)}.`);
      return;
    }

    const nombreProveedor = proveedores.find((p) => p.proveedor_id === proveedorAbierto)?.proveedor_nombre ?? "este proveedor";
    const montoTexto = monedaMetodo === "USD" ? `$${montoEscrito.toFixed(2)}` : `Bs ${montoEscrito.toFixed(2)}`;
    setConfirmacionAbono({
      usd,
      tasa,
      mensaje: `¿Registrar el abono de ${montoTexto} a ${nombreProveedor} (factura ${facturaAbono.numero_factura})?`,
    });
  }

  async function ejecutarAbono() {
    if (!facturaAbono || !confirmacionAbono) return;
    const { usd, tasa } = confirmacionAbono;
    setConfirmacionAbono(null);
    try {
      // Misma corrección que en el abono de clientes: transacción real
      // en Rust en vez de BEGIN/COMMIT sueltos desde el frontend.
      await invoke("registrar_pago_proveedor", {
        input: {
          factura_compra_id: facturaAbono.id,
          monto_usd: usd,
          tasa_cambio_dia: tasa,
          monto_bs: usd * tasa,
          metodo,
          referencia: referencia.trim() || null,
        },
      });
    } catch (e) {
      setMensaje(`No se pudo registrar el pago: ${String(e)}`);
      return;
    }

    setFacturaAbono(null);
    setMontoBs("");
    setReferencia("");
    await cargarProveedores();
    await recargarFacturasProveedor();
  }

  async function recargarFacturasProveedor() {
    if (!proveedorAbierto) return;
    const db2 = await getDb();
    const rows = await db2.select<FacturaPendiente[]>(
      `SELECT id, numero_factura, fecha, moneda, tasa_cambio_dia, monto_total_usd, monto_pagado_usd, estado
       FROM facturas_compra WHERE proveedor_id = $1 AND estado != 'PAGADA' ORDER BY fecha`,
      [proveedorAbierto]
    );
    setFacturas(rows);
  }

  function empezarAjuste(f: FacturaPendiente) {
    setFacturaAjuste(f);
    setNuevoMontoAjuste(f.monto_total_usd.toFixed(2));
    setMotivoAjuste("");
    setMensajeAjuste(null);
  }

  async function confirmarAjuste() {
    if (!facturaAjuste) return;
    const nuevoTotal = Number(nuevoMontoAjuste);
    if (nuevoMontoAjuste === "" || isNaN(nuevoTotal) || nuevoTotal < 0) {
      setMensajeAjuste("Indica el monto total real de la factura (puede ser 0).");
      return;
    }
    if (!motivoAjuste.trim()) {
      setMensajeAjuste("Indica el motivo del ajuste (ej. producto devuelto, descuento).");
      return;
    }
    try {
      await invoke("ajustar_factura_compra", {
        input: {
          factura_compra_id: facturaAjuste.id,
          nuevo_monto_total_usd: nuevoTotal,
          motivo: motivoAjuste.trim(),
        },
      });
    } catch (e) {
      setMensajeAjuste(`No se pudo ajustar la factura: ${String(e)}`);
      return;
    }

    setFacturaAjuste(null);
    setNuevoMontoAjuste("");
    setMotivoAjuste("");
    await cargarProveedores();
    await recargarFacturasProveedor();
  }

  async function empezarNotaCredito(f: FacturaPendiente) {
    setFacturaNotaCredito(f);
    limpiarProductosCredito();
    setCantidadesCredito({});
    setMotivoNotaCredito("");
    setMensajeNotaCredito(null);
    const db = await getDb();
    const items = await db.select<
      { producto_id: string; producto_nombre: string; costo_unitario_usd: number; cantidad_comprada: number }[]
    >(
      `SELECT ifc.producto_id, p.nombre as producto_nombre, ifc.costo_unitario_usd, ifc.cantidad as cantidad_comprada
       FROM items_factura_compra ifc JOIN productos p ON p.id = ifc.producto_id
       WHERE ifc.factura_compra_id = $1
       ORDER BY p.nombre`,
      [f.id]
    );
    setItemsFacturaCredito(items);
  }

  function limpiarProductosCredito() {
    ultimaBusquedaCredito.current += 1;
    setCostosEditadosCredito({});
    setProductosAgregadosCredito([]);
    setBusquedaCredito("");
    setResultadosCredito([]);
  }

  async function buscarProductoCredito(texto: string) {
    setBusquedaCredito(texto);
    const busqueda = ++ultimaBusquedaCredito.current;
    if (!texto.trim()) {
      setResultadosCredito([]);
      return;
    }
    const db = await getDb();
    const rows = await db.select<{ id: string; nombre: string; codigo_barra: string; stock_actual: number }[]>(
      `SELECT id, nombre, codigo_barra, stock_actual FROM productos
       WHERE codigo_barra LIKE $1 OR codigo_proveedor LIKE $1 OR ${sqlSinAcentos("nombre")} LIKE $2
       ORDER BY nombre LIMIT 20`,
      [`%${texto.trim()}%`, `%${normalizarTexto(texto.trim())}%`]
    );
    if (busqueda === ultimaBusquedaCredito.current) setResultadosCredito(rows);
  }

  // Propone lo último que se le compró a este proveedor; si nunca se le
  // compró, el costo actual del producto.
  async function agregarProductoCredito(p: { id: string; nombre: string; stock_actual: number }) {
    if (!facturaNotaCredito) return;
    ultimaBusquedaCredito.current += 1;
    setBusquedaCredito("");
    setResultadosCredito([]);
    const yaEsta =
      itemsFacturaCredito.some((it) => it.producto_id === p.id) ||
      productosAgregadosCredito.some((it) => it.producto_id === p.id);
    if (yaEsta) return;

    const db = await getDb();
    const filas = await db.select<{ costo: number }[]>(
      `SELECT COALESCE(
         (SELECT ifc.costo_unitario_usd
          FROM items_factura_compra ifc
          JOIN facturas_compra fc ON fc.id = ifc.factura_compra_id
          WHERE ifc.producto_id = $1
            AND fc.proveedor_id = (SELECT proveedor_id FROM facturas_compra WHERE id = $2)
          ORDER BY fc.fecha DESC LIMIT 1),
         p.costo_actual_usd
       ) as costo
       FROM productos p WHERE p.id = $1`,
      [p.id, facturaNotaCredito.id]
    );
    const costo = filas[0]?.costo ?? 0;
    setProductosAgregadosCredito((prev) =>
      prev.some((it) => it.producto_id === p.id)
        ? prev
        : [
            ...prev,
            {
              producto_id: p.id,
              producto_nombre: p.nombre,
              stock_actual: p.stock_actual,
              costo: costo > 0 ? String(costo) : "",
            },
          ]
    );
  }

  function quitarProductoCredito(productoId: string) {
    setProductosAgregadosCredito((prev) => prev.filter((it) => it.producto_id !== productoId));
    setCantidadesCredito((prev) => {
      const resto = { ...prev };
      delete resto[productoId];
      return resto;
    });
  }

  function costoLineaFacturaCredito(it: { producto_id: string; costo_unitario_usd: number }) {
    return costosEditadosCredito[it.producto_id] ?? String(it.costo_unitario_usd);
  }

  const montoNotaCreditoUsd =
    itemsFacturaCredito.reduce((acc, it) => {
      const cant = Number(cantidadesCredito[it.producto_id] || "0");
      const costo = Number(costoLineaFacturaCredito(it) || "0");
      return acc + (cant > 0 && costo > 0 ? cant * costo : 0);
    }, 0) +
    productosAgregadosCredito.reduce((acc, it) => {
      const cant = Number(cantidadesCredito[it.producto_id] || "0");
      const costo = Number(it.costo || "0");
      return acc + (cant > 0 && costo > 0 ? cant * costo : 0);
    }, 0);

  const [confirmacionNotaCredito, setConfirmacionNotaCredito] = useState<{
    items: { producto_id: string; cantidad: number; costo_unitario_usd?: number }[];
    mensaje: string;
  } | null>(null);

  function confirmarNotaCredito() {
    if (!facturaNotaCredito) return;
    const items = [
      ...itemsFacturaCredito.map((it) => ({ producto_id: it.producto_id, costo: costoLineaFacturaCredito(it) })),
      ...productosAgregadosCredito.map((it) => ({ producto_id: it.producto_id, costo: it.costo })),
    ]
      .map((it) => ({
        producto_id: it.producto_id,
        cantidad: Number(cantidadesCredito[it.producto_id] || "0"),
        costo_unitario_usd: Number(it.costo || "0"),
      }))
      .filter((it) => it.cantidad > 0);
    if (items.length === 0) {
      setMensajeNotaCredito("Indica la cantidad de al menos un producto a acreditar.");
      return;
    }
    if (items.some((it) => !(it.costo_unitario_usd > 0))) {
      setMensajeNotaCredito("Indica un costo mayor a 0 para cada producto de la nota.");
      return;
    }
    if (!motivoNotaCredito.trim()) {
      setMensajeNotaCredito("Indica el motivo de la nota de crédito.");
      return;
    }
    setConfirmacionNotaCredito({
      items,
      mensaje: `¿Registrar esta nota de crédito por USD ${montoNotaCreditoUsd.toFixed(2)}? Esto rebaja el stock de los productos elegidos y el monto de la factura ${facturaNotaCredito.numero_factura}.`,
    });
  }

  async function ejecutarNotaCredito() {
    if (!facturaNotaCredito || !confirmacionNotaCredito) return;
    const { items } = confirmacionNotaCredito;
    setConfirmacionNotaCredito(null);
    setGuardandoNotaCredito(true);
    try {
      await invoke("registrar_nota_credito_compra", {
        input: {
          id: crypto.randomUUID(),
          factura_compra_id: facturaNotaCredito.id,
          items,
          motivo: motivoNotaCredito.trim(),
          fecha_hora: fechaHoraVenezuela(),
        },
      });
    } catch (e) {
      setMensajeNotaCredito(`No se pudo registrar la nota de crédito: ${String(e)}`);
      setGuardandoNotaCredito(false);
      return;
    }

    setGuardandoNotaCredito(false);
    setFacturaNotaCredito(null);
    setItemsFacturaCredito([]);
    limpiarProductosCredito();
    setCantidadesCredito({});
    setMotivoNotaCredito("");
    await cargarProveedores();
    await recargarFacturasProveedor();
  }

  const totalGeneralUsd = proveedores.reduce((acc, p) => acc + p.total_pendiente_usd, 0);

  async function exportarProveedores(formato: FormatoExport) {
    await exportarDatos(formato, "cuentas_por_pagar.xlsx", [
      {
        nombre: "Cuentas por pagar",
        columnas: ["Proveedor", "Facturas pendientes", "Saldo USD", "Saldo Bs (hoy)"],
        filas: proveedores.map((p) => [
          p.proveedor_nombre,
          p.num_facturas,
          p.total_pendiente_usd,
          p.total_pendiente_usd * config.tasa_cambio_dia,
        ]),
      },
    ]);
  }

  return (
    <div className="card">
      <h2>Proveedores con saldo pendiente</h2>
      <p className="hint">
        El saldo en bolívares se calcula a la tasa del día de hoy ({config.tasa_cambio_dia.toFixed(2)}{" "}
        Bs/$) — cambia solo si cambias la tasa arriba, no la de cada factura.
      </p>
      <div className="totales" style={{ marginBottom: 12 }}>
        <strong>
          Total pendiente a todos los proveedores: USD {totalGeneralUsd.toFixed(2)}{" "}
          <span className="hint" style={{ margin: 0 }}>
            (Bs {(totalGeneralUsd * config.tasa_cambio_dia).toFixed(2)})
          </span>
        </strong>
        <BotonExportar onExportar={exportarProveedores} disabled={proveedores.length === 0} />
      </div>
      <table>
        <thead>
          <tr>
            <th>Proveedor</th>
            <th>Facturas pendientes</th>
            <th>Saldo USD</th>
            <th>Saldo Bs (hoy)</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {proveedores.map((p) => (
            <Fragment key={p.proveedor_id}>
              <tr>
                <td>{p.proveedor_nombre}</td>
                <td>{p.num_facturas}</td>
                <td>{p.total_pendiente_usd.toFixed(2)}</td>
                <td>{(p.total_pendiente_usd * config.tasa_cambio_dia).toFixed(2)}</td>
                <td>
                  <button className="link-btn" onClick={() => abrirProveedor(p.proveedor_id)}>
                    {proveedorAbierto === p.proveedor_id ? "ocultar" : "ver facturas"}
                  </button>
                </td>
              </tr>
              {proveedorAbierto === p.proveedor_id && (
                <tr>
                  <td colSpan={5}>
                    <table>
                      <thead>
                        <tr>
                          <th>Factura</th>
                          <th>Fecha</th>
                          <th>Días</th>
                          <th>Moneda</th>
                          <th>Total USD</th>
                          <th>Saldo USD</th>
                          <th>Saldo Bs (hoy)</th>
                          <th>Estado</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {facturas.map((f) => {
                          const saldoUsd = f.monto_total_usd - f.monto_pagado_usd;
                          const dias = diasTranscurridos(f.fecha);
                          return (
                            <tr key={f.id}>
                              <td>{f.numero_factura}</td>
                              <td>{new Date(f.fecha).toLocaleDateString("es-VE")}</td>
                              <td style={{ color: colorVencimiento(dias), fontWeight: dias > 15 ? 700 : 400 }}>
                                {dias}
                              </td>
                              <td>{f.moneda}</td>
                              <td>{f.monto_total_usd.toFixed(2)}</td>
                              <td>{saldoUsd.toFixed(2)}</td>
                              <td>{(saldoUsd * config.tasa_cambio_dia).toFixed(2)}</td>
                              <td>{f.estado}</td>
                              <td>
                                <button className="link-btn" onClick={() => empezarAbono(f)}>
                                  registrar pago
                                </button>
                                <button className="link-btn" onClick={() => empezarAjuste(f)}>
                                  ajustar monto
                                </button>
                                <button className="link-btn" onClick={() => empezarNotaCredito(f)}>
                                  nota de crédito
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
          {proveedores.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                No hay facturas de proveedor pendientes.
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {facturaAbono && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2>
            Pago a {proveedores.find((p) => p.proveedor_id === proveedorAbierto)?.proveedor_nombre ?? "proveedor"} (factura{" "}
            {facturaAbono.numero_factura})
          </h2>
          <p className="hint">
            Saldo pendiente: USD {(facturaAbono.monto_total_usd - facturaAbono.monto_pagado_usd).toFixed(2)}.
            Ingresa cuánto pagas hoy y a qué tasa.
          </p>
          <div className="form-row">
            <input
              placeholder={monedaDeMetodo(metodo) === "USD" ? "Monto $" : "Monto Bs"}
              type="number"
              step="0.01"
              value={montoBs}
              onChange={(e) => setMontoBs(e.target.value)}
            />
            <input placeholder="Tasa del día" type="number" step="0.01" value={tasaPago} onChange={(e) => setTasaPago(e.target.value)} />
            <select value={metodo} onChange={(e) => setMetodo(e.target.value)}>
              <option value="PUNTO_VENTA">Punto de venta</option>
              <option value="BIOPAGO">Biopago</option>
              <option value="PAGO_MOVIL">Pago móvil</option>
              <option value="EFECTIVO">Efectivo</option>
              <option value="DIVISAS">Divisas</option>
              <option value="TRANSFERENCIA">Transferencia</option>
            </select>
            <input
              placeholder="Referencia bancaria (opcional)"
              value={referencia}
              onChange={(e) => setReferencia(e.target.value)}
            />
            <button onClick={confirmarAbono}>Confirmar pago</button>
            <button className="link-btn" onClick={() => setFacturaAbono(null)}>
              cancelar
            </button>
          </div>
          {mensaje && <p className="error">{mensaje}</p>}
        </div>
      )}

      {facturaAjuste && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2>Ajustar factura {facturaAjuste.numero_factura}</h2>
          <p className="hint">
            Total original: USD {facturaAjuste.monto_total_usd.toFixed(2)}
            {facturaAjuste.monto_pagado_usd > 0 && ` — ya pagado: USD ${facturaAjuste.monto_pagado_usd.toFixed(2)}`}.
            Escribe el monto REAL que hay que pagarle al proveedor (ej. si se devolvió un producto
            o hubo un descuento) — la diferencia queda registrada con el motivo, no se pierde.
          </p>
          <div className="form-row">
            <input
              placeholder="Nuevo monto total (USD)"
              type="number"
              step="0.01"
              value={nuevoMontoAjuste}
              onChange={(e) => setNuevoMontoAjuste(e.target.value)}
            />
            <input
              placeholder="Motivo (ej. producto devuelto)"
              value={motivoAjuste}
              onChange={(e) => setMotivoAjuste(e.target.value)}
              style={{ flex: 2 }}
            />
            <button onClick={confirmarAjuste}>Confirmar ajuste</button>
            <button className="link-btn" onClick={() => setFacturaAjuste(null)}>
              cancelar
            </button>
          </div>
          {mensajeAjuste && <p className="error">{mensajeAjuste}</p>}
        </div>
      )}

      {facturaNotaCredito && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2>Nota de crédito — factura {facturaNotaCredito.numero_factura}</h2>
          <p className="hint">
            Para cuando de verdad se devuelve mercancía al proveedor: indica cuánto se devuelve de cada
            producto — el stock baja solo y el monto de la factura se recalcula al costo con el que se
            compró esta factura. Corrige el costo si la nota del proveedor trae otro. Si el producto no está en esta factura,
            búscalo abajo.
          </p>
          {itemsFacturaCredito.length === 0 && productosAgregadosCredito.length === 0 ? (
            <p className="hint">Esta factura no tiene productos registrados.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>Comprado</th>
                  <th>Costo unit. USD</th>
                  <th>Cantidad a acreditar</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {itemsFacturaCredito.map((it) => (
                  <tr key={it.producto_id}>
                    <td>{it.producto_nombre}</td>
                    <td>{it.cantidad_comprada}</td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        style={{ width: 90 }}
                        aria-label={`Costo unitario en USD de ${it.producto_nombre}`}
                        value={costoLineaFacturaCredito(it)}
                        onChange={(e) =>
                          setCostosEditadosCredito((prev) => ({ ...prev, [it.producto_id]: e.target.value }))
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        max={it.cantidad_comprada}
                        step="1"
                        style={{ width: 90 }}
                        value={cantidadesCredito[it.producto_id] ?? ""}
                        onChange={(e) =>
                          setCantidadesCredito((prev) => ({ ...prev, [it.producto_id]: e.target.value }))
                        }
                      />
                    </td>
                    <td></td>
                  </tr>
                ))}
                {productosAgregadosCredito.map((it) => (
                  <tr key={it.producto_id}>
                    <td>{it.producto_nombre}</td>
                    <td className="hint">No está en esta factura (stock: {it.stock_actual})</td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        style={{ width: 90 }}
                        aria-label={`Costo unitario en USD de ${it.producto_nombre}`}
                        value={it.costo}
                        onChange={(e) =>
                          setProductosAgregadosCredito((prev) =>
                            prev.map((x) => (x.producto_id === it.producto_id ? { ...x, costo: e.target.value } : x))
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        step="1"
                        style={{ width: 90 }}
                        aria-label={`Cantidad a acreditar de ${it.producto_nombre}`}
                        value={cantidadesCredito[it.producto_id] ?? ""}
                        onChange={(e) =>
                          setCantidadesCredito((prev) => ({ ...prev, [it.producto_id]: e.target.value }))
                        }
                      />
                    </td>
                    <td>
                      <button className="link-btn" onClick={() => quitarProductoCredito(it.producto_id)}>
                        quitar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="form-row" style={{ marginTop: 10 }}>
            <input
              placeholder="Buscar otro producto por nombre o código"
              value={busquedaCredito}
              onChange={(e) => buscarProductoCredito(e.target.value)}
              style={{ flex: 1 }}
            />
          </div>
          {busquedaCredito.trim() !== "" && resultadosCredito.length > 0 && (
            <ul
              style={{
                listStyle: "none",
                margin: "4px 0 0",
                padding: 4,
                maxHeight: 200,
                overflowY: "auto",
                border: "1px solid var(--border)",
                borderRadius: 6,
              }}
            >
              {resultadosCredito.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    className="link-btn"
                    style={{ width: "100%", textAlign: "left", padding: "8px 10px", fontSize: 14 }}
                    onClick={() => agregarProductoCredito(p)}
                  >
                    {p.nombre} <span className="hint">({p.codigo_barra}) · stock: {p.stock_actual}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p style={{ fontWeight: 600, marginTop: 10 }}>Total a acreditar: USD {montoNotaCreditoUsd.toFixed(2)}</p>
          <div className="form-row">
            <input
              placeholder="Motivo (ej. producto dañado/vencido)"
              value={motivoNotaCredito}
              onChange={(e) => setMotivoNotaCredito(e.target.value)}
              style={{ flex: 2 }}
            />
            <button onClick={confirmarNotaCredito} disabled={guardandoNotaCredito}>
              {guardandoNotaCredito ? <><span className="spinner spinner-boton" aria-hidden="true" />Guardando…</> : "Confirmar nota de crédito"}
            </button>
            <button
              className="link-btn"
              onClick={() => {
                setFacturaNotaCredito(null);
                setItemsFacturaCredito([]);
                limpiarProductosCredito();
              }}
            >
              cancelar
            </button>
          </div>
          {mensajeNotaCredito && <p className="error">{mensajeNotaCredito}</p>}
        </div>
      )}
      {confirmacionAbono && (
        <ConfirmacionModal
          mensaje={confirmacionAbono.mensaje}
          onConfirmar={ejecutarAbono}
          onCancelar={() => setConfirmacionAbono(null)}
          textoConfirmar="Sí, registrar"
        />
      )}
      {confirmacionNotaCredito && (
        <ConfirmacionModal
          mensaje={confirmacionNotaCredito.mensaje}
          onConfirmar={ejecutarNotaCredito}
          onCancelar={() => setConfirmacionNotaCredito(null)}
          textoConfirmar="Sí, registrar"
        />
      )}
    </div>
  );
}

type FacturaCompraPagada = {
  id: string;
  numero_factura: string;
  fecha: string;
  proveedor_nombre: string;
  moneda: string;
  tasa_cambio_dia: number;
  monto_total_usd: number;
  ultimo_pago: string | null;
};

type ItemFacturaCompraDetalle = {
  producto_nombre: string;
  cantidad: number;
  costo_unitario_usd: number;
};

type PagoProveedorDetalle = {
  monto_usd: number;
  monto_bs: number;
  metodo: string;
  referencia: string | null;
  created_at: string;
};

type AjusteFacturaDetalle = {
  monto_anterior_usd: number;
  monto_nuevo_usd: number;
  motivo: string;
  created_at: string;
};

// Historial de facturas de proveedor YA pagadas por completo — separado de
// "Por pagar" (que solo lista las pendientes), para poder revisar y
// reimprimir lo que ya se saldó sin mezclarlo con la deuda actual.
function FacturasPagadas() {
  const [facturas, setFacturas] = useState<FacturaCompraPagada[]>([]);
  const [busqueda, setBusqueda] = useState("");
  const [detalleAbierto, setDetalleAbierto] = useState<string | null>(null);
  const [items, setItems] = useState<ItemFacturaCompraDetalle[]>([]);
  const [pagos, setPagos] = useState<PagoProveedorDetalle[]>([]);
  const [ajustes, setAjustes] = useState<AjusteFacturaDetalle[]>([]);

  async function cargar() {
    const db = await getDb();
    const term = busqueda.trim();
    const rows = await db.select<FacturaCompraPagada[]>(
      `SELECT fc.id, fc.numero_factura, fc.fecha, pr.nombre as proveedor_nombre, fc.moneda,
              fc.tasa_cambio_dia, fc.monto_total_usd,
              (SELECT MAX(pp.created_at) FROM pagos_proveedor pp WHERE pp.factura_compra_id = fc.id) as ultimo_pago
       FROM facturas_compra fc JOIN proveedores pr ON pr.id = fc.proveedor_id
       WHERE fc.estado = 'PAGADA' AND (${sqlSinAcentos("pr.nombre")} LIKE $1 OR fc.numero_factura LIKE $2)
       ORDER BY fc.fecha DESC LIMIT 200`,
      [`%${normalizarTexto(term)}%`, `%${term}%`]
    );
    setFacturas(rows);
  }

  useEffect(() => {
    const timer = setTimeout(cargar, 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busqueda]);

  async function toggleDetalle(f: FacturaCompraPagada) {
    if (detalleAbierto === f.id) {
      setDetalleAbierto(null);
      setItems([]);
      setPagos([]);
      setAjustes([]);
      return;
    }
    setDetalleAbierto(f.id);
    const db = await getDb();
    const itemsRows = await db.select<ItemFacturaCompraDetalle[]>(
      `SELECT p.nombre as producto_nombre, i.cantidad, i.costo_unitario_usd
       FROM items_factura_compra i JOIN productos p ON p.id = i.producto_id
       WHERE i.factura_compra_id = $1`,
      [f.id]
    );
    setItems(itemsRows);
    const pagosRows = await db.select<PagoProveedorDetalle[]>(
      `SELECT monto_usd, monto_bs, metodo, referencia, created_at
       FROM pagos_proveedor WHERE factura_compra_id = $1 ORDER BY created_at`,
      [f.id]
    );
    setPagos(pagosRows);
    const ajustesRows = await db.select<AjusteFacturaDetalle[]>(
      `SELECT monto_anterior_usd, monto_nuevo_usd, motivo, created_at
       FROM ajustes_factura_compra WHERE factura_compra_id = $1 ORDER BY created_at`,
      [f.id]
    );
    setAjustes(ajustesRows);
  }

  return (
    <div className="card">
      <div className="form-row" style={{ alignItems: "center", justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>Facturas de proveedor ya pagadas</h2>
        <button type="button" className="no-print" onClick={() => window.print()}>
          Imprimir
        </button>
      </div>
      <input
        placeholder="Buscar por proveedor o número de factura"
        value={busqueda}
        onChange={(e) => setBusqueda(e.target.value)}
        style={{ marginBottom: 10, width: "100%", padding: "8px 10px", border: "1px solid var(--border-input)", borderRadius: 6 }}
      />
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>Factura</th>
              <th>Proveedor</th>
              <th>Fecha</th>
              <th>Moneda</th>
              <th>Total USD</th>
              <th>Total Bs</th>
              <th>Último pago</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {facturas.map((f) => (
              <Fragment key={f.id}>
                <tr>
                  <td>{f.numero_factura}</td>
                  <td>{f.proveedor_nombre}</td>
                  <td>{new Date(f.fecha).toLocaleDateString("es-VE")}</td>
                  <td>{f.moneda}</td>
                  <td>{f.monto_total_usd.toFixed(2)}</td>
                  <td>{(f.monto_total_usd * f.tasa_cambio_dia).toFixed(2)}</td>
                  <td>{f.ultimo_pago ? new Date(f.ultimo_pago).toLocaleDateString("es-VE") : "—"}</td>
                  <td>
                    <button className="link-btn" onClick={() => toggleDetalle(f)}>
                      {detalleAbierto === f.id ? "ocultar detalle" : "ver detalle"}
                    </button>
                  </td>
                </tr>
                {detalleAbierto === f.id && (
                  <tr>
                    <td colSpan={8}>
                      <p className="hint" style={{ marginTop: 0 }}>
                        Productos de la factura
                      </p>
                      <table>
                        <thead>
                          <tr>
                            <th>Producto</th>
                            <th>Cantidad</th>
                            <th>Costo unit. USD</th>
                          </tr>
                        </thead>
                        <tbody>
                          {items.map((it, i) => (
                            <tr key={i}>
                              <td>{it.producto_nombre}</td>
                              <td>{it.cantidad}</td>
                              <td>{it.costo_unitario_usd.toFixed(4)}</td>
                            </tr>
                          ))}
                          {items.length === 0 && (
                            <tr>
                              <td colSpan={3} className="empty">
                                Sin ítems.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                      <p className="hint">Pagos realizados</p>
                      <table>
                        <thead>
                          <tr>
                            <th>Fecha</th>
                            <th>Método</th>
                            <th>Monto USD</th>
                            <th>Monto Bs</th>
                            <th>Referencia</th>
                          </tr>
                        </thead>
                        <tbody>
                          {pagos.map((p, i) => (
                            <tr key={i}>
                              <td>{new Date(p.created_at).toLocaleDateString("es-VE")}</td>
                              <td>{p.metodo.split("_").join(" ")}</td>
                              <td>{p.monto_usd.toFixed(2)}</td>
                              <td>{p.monto_bs.toFixed(2)}</td>
                              <td>{p.referencia ?? "—"}</td>
                            </tr>
                          ))}
                          {pagos.length === 0 && (
                            <tr>
                              <td colSpan={5} className="empty">
                                Sin pagos registrados.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                      {ajustes.length > 0 && (
                        <>
                          <p className="hint">Ajustes al monto</p>
                          <table>
                            <thead>
                              <tr>
                                <th>Fecha</th>
                                <th>Monto anterior</th>
                                <th>Monto nuevo</th>
                                <th>Motivo</th>
                              </tr>
                            </thead>
                            <tbody>
                              {ajustes.map((a, i) => (
                                <tr key={i}>
                                  <td>{new Date(a.created_at).toLocaleDateString("es-VE")}</td>
                                  <td>USD {a.monto_anterior_usd.toFixed(2)}</td>
                                  <td>USD {a.monto_nuevo_usd.toFixed(2)}</td>
                                  <td>{a.motivo}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {facturas.length === 0 && (
              <tr>
                <td colSpan={8} className="empty">
                  No hay facturas de proveedor pagadas todavía.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Solo aparece al imprimir — listado simple para archivo/revisión. */}
      <div className="imprimible">
        <h2>Facturas de proveedor pagadas</h2>
        <p>Impreso el {new Date().toLocaleString("es-VE")}</p>
        <table>
          <thead>
            <tr>
              <th>Factura</th>
              <th>Proveedor</th>
              <th>Fecha</th>
              <th>Total USD</th>
              <th>Total Bs</th>
              <th>Último pago</th>
            </tr>
          </thead>
          <tbody>
            {facturas.map((f) => (
              <tr key={f.id}>
                <td>{f.numero_factura}</td>
                <td>{f.proveedor_nombre}</td>
                <td>{new Date(f.fecha).toLocaleDateString("es-VE")}</td>
                <td>{f.monto_total_usd.toFixed(2)}</td>
                <td>{(f.monto_total_usd * f.tasa_cambio_dia).toFixed(2)}</td>
                <td>{f.ultimo_pago ? new Date(f.ultimo_pago).toLocaleDateString("es-VE") : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Quincena actual (1-15 o 16-fin de mes) en Venezuela, como valores por
// defecto del reporte de comisiones — así lo primero que se ve al entrar
// ya es el período que toca pagar, sin tener que calcularlo a mano.
function quincenaActual(): { desde: string; hasta: string } {
  const hoy = fechaHoraVenezuela().slice(0, 10);
  const [anio, mes, dia] = hoy.split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (dia <= 15) {
    return { desde: `${anio}-${pad(mes)}-01`, hasta: `${anio}-${pad(mes)}-15` };
  }
  const ultimoDia = new Date(anio, mes, 0).getDate(); // día 0 del mes siguiente = último del actual
  return { desde: `${anio}-${pad(mes)}-16`, hasta: `${anio}-${pad(mes)}-${pad(ultimoDia)}` };
}

type ComisionRepartidor = {
  repartidor_id: string | null;
  repartidor_nombre: string | null;
  num_ventas: number;
  total_productos: number;
};

type VentaSinRepartidor = {
  id: string;
  numero_ticket: string;
  fecha_hora: string;
  cliente_nombre: string | null;
};

// Repartidores ("chivos") + reporte de comisión por quincena — $0.10 por
// cada producto entregado en una venta canal=DELIVERY (por WhatsApp o por
// la app), sea cual sea el origen. Reemplaza el cálculo a mano que se
// hacía contando el producto placeholder "DELIVERY" del carrito.
function ComisionesDelivery() {
  const [repartidores, setRepartidores] = useState<Repartidor[]>([]);
  const [nombreNuevo, setNombreNuevo] = useState("");
  const [mensajeRepartidor, setMensajeRepartidor] = useState<string | null>(null);

  const inicial = quincenaActual();
  const [desde, setDesde] = useState(inicial.desde);
  const [hasta, setHasta] = useState(inicial.hasta);
  const [comisiones, setComisiones] = useState<ComisionRepartidor[]>([]);
  const [sinAsignar, setSinAsignar] = useState<VentaSinRepartidor[]>([]);

  async function cargarRepartidores() {
    const db = await getDb();
    setRepartidores(await db.select<Repartidor[]>("SELECT * FROM repartidores ORDER BY activo DESC, nombre"));
  }

  useEffect(() => {
    cargarRepartidores();
  }, []);

  async function agregarRepartidor() {
    const nombre = nombreNuevo.trim();
    if (!nombre) return;
    const db = await getDb();
    await db.execute("INSERT INTO repartidores (id, nombre, activo) VALUES ($1,$2,1)", [crypto.randomUUID(), nombre]);
    setNombreNuevo("");
    setMensajeRepartidor(null);
    await cargarRepartidores();
  }

  async function toggleActivoRepartidor(r: Repartidor) {
    const db = await getDb();
    await db.execute("UPDATE repartidores SET activo = $1 WHERE id = $2", [r.activo ? 0 : 1, r.id]);
    await cargarRepartidores();
  }

  async function cargarComisiones() {
    const db = await getDb();
    // Un producto por peso (ej. 0.2kg) cuenta como 1 producto entero, no
    // como 0.2 — mismo criterio que Reportes/Estadísticas, la comisión es
    // por PRODUCTO entregado, no por kilo.
    const rows = await db.select<ComisionRepartidor[]>(
      `SELECT v.repartidor_id, r.nombre as repartidor_nombre,
              COUNT(DISTINCT v.id) as num_ventas,
              COALESCE(SUM(CASE WHEN p.por_peso = 1 THEN 1 ELSE vi.cantidad END), 0) as total_productos
       FROM ventas v
       JOIN venta_items vi ON vi.venta_id = v.id AND vi.producto_id != $3
       JOIN productos p ON p.id = vi.producto_id
       LEFT JOIN repartidores r ON r.id = v.repartidor_id
       WHERE v.canal = 'DELIVERY' AND date(v.fecha_hora) BETWEEN $1 AND $2
       GROUP BY v.repartidor_id
       ORDER BY repartidor_nombre IS NULL, repartidor_nombre`,
      [desde, hasta, PRODUCTO_DELIVERY_ID]
    );
    setComisiones(rows);

    const sinAsignarRows = await db.select<VentaSinRepartidor[]>(
      `SELECT id, numero_ticket, fecha_hora, cliente_nombre FROM ventas
       WHERE canal = 'DELIVERY' AND repartidor_id IS NULL AND date(fecha_hora) BETWEEN $1 AND $2
       ORDER BY fecha_hora`,
      [desde, hasta]
    );
    setSinAsignar(sinAsignarRows);
  }

  useEffect(() => {
    cargarComisiones();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desde, hasta]);

  const totalProductosGlobal = comisiones.reduce((acc, c) => acc + c.total_productos, 0);
  const totalComisionGlobal = totalProductosGlobal * COMISION_USD_POR_PRODUCTO;

  return (
    <div>
      <div className="card">
        <h2>Repartidores</h2>
        <p className="hint">
          Se les paga USD {COMISION_USD_POR_PRODUCTO.toFixed(2)} por cada producto que entreguen
          (delivery por WhatsApp o por la app) — el reporte de abajo lo calcula solo.
        </p>
        <div className="form-row">
          <input
            placeholder="Nombre del repartidor"
            value={nombreNuevo}
            onChange={(e) => setNombreNuevo(e.target.value)}
          />
          <button type="button" onClick={agregarRepartidor}>
            Agregar
          </button>
        </div>
        {mensajeRepartidor && <p className="error">{mensajeRepartidor}</p>}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
          {repartidores.map((r) => (
            <span
              key={r.id}
              className={`badge ${r.activo ? "badge-ok" : "badge-agotado"}`}
              style={{ display: "flex", alignItems: "center", gap: 6 }}
            >
              {r.nombre}
              <button
                type="button"
                className="link-btn"
                style={{ fontSize: 11, padding: 0 }}
                onClick={() => toggleActivoRepartidor(r)}
              >
                {r.activo ? "desactivar" : "activar"}
              </button>
            </span>
          ))}
          {repartidores.length === 0 && <p className="hint" style={{ margin: 0 }}>Sin repartidores todavía.</p>}
        </div>
      </div>

      <div className="card">
        <div className="form-row" style={{ alignItems: "center", justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>Comisiones de delivery</h2>
          <button type="button" className="no-print" onClick={() => window.print()}>
            Imprimir
          </button>
        </div>
        <div className="form-row">
          <label style={{ alignSelf: "center" }}>Desde</label>
          <input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} />
          <label style={{ alignSelf: "center" }}>Hasta</label>
          <input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} />
        </div>

        {sinAsignar.length > 0 && (
          <div className="aviso-credito" style={{ marginTop: 10 }}>
            <p style={{ margin: 0 }}>
              ⚠ Hay {sinAsignar.length} venta{sinAsignar.length === 1 ? "" : "s"} de delivery en este
              período sin repartidor asignado (no están incluidas en los totales de abajo) — asígnalas
              desde Facturas antes de pagar:
            </p>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {sinAsignar.map((v) => (
                <li key={v.id} style={{ fontSize: 13 }}>
                  {v.numero_ticket} — {v.cliente_nombre ?? "Consumidor final"} (
                  {new Date(v.fecha_hora).toLocaleDateString("es-VE")})
                </li>
              ))}
            </ul>
          </div>
        )}

        <div style={{ overflowX: "auto", marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>Repartidor</th>
                <th>Ventas entregadas</th>
                <th>Productos entregados</th>
                <th>Comisión USD</th>
              </tr>
            </thead>
            <tbody>
              {comisiones.map((c) => (
                <tr key={c.repartidor_id ?? "sin-repartidor"}>
                  <td>{c.repartidor_nombre ?? "— sin asignar —"}</td>
                  <td>{c.num_ventas}</td>
                  <td>{c.total_productos}</td>
                  <td>{(c.total_productos * COMISION_USD_POR_PRODUCTO).toFixed(2)}</td>
                </tr>
              ))}
              {comisiones.length === 0 && (
                <tr>
                  <td colSpan={4} className="empty">
                    Sin ventas de delivery en este período.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="totales" style={{ marginTop: 10 }}>
          <span>Total productos entregados: {totalProductosGlobal}</span>
          <strong>Total comisiones: USD {totalComisionGlobal.toFixed(2)}</strong>
        </div>
      </div>

      {/* Solo aparece al imprimir. */}
      <div className="imprimible">
        <h2>Comisiones de delivery — {desde} a {hasta}</h2>
        <p>Impreso el {new Date().toLocaleString("es-VE")}</p>
        <table>
          <thead>
            <tr>
              <th>Repartidor</th>
              <th>Ventas entregadas</th>
              <th>Productos entregados</th>
              <th>Comisión USD</th>
            </tr>
          </thead>
          <tbody>
            {comisiones.map((c) => (
              <tr key={c.repartidor_id ?? "sin-repartidor"}>
                <td>{c.repartidor_nombre ?? "— sin asignar —"}</td>
                <td>{c.num_ventas}</td>
                <td>{c.total_productos}</td>
                <td>{(c.total_productos * COMISION_USD_POR_PRODUCTO).toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          <strong>Total: USD {totalComisionGlobal.toFixed(2)}</strong>
        </p>
      </div>
    </div>
  );
}

type CreditoPagado = {
  id: string;
  venta_id: string;
  monto_usd: number;
  monto_bs: number;
  metodo: string | null;
  created_at: string;
  numero_ticket: string;
  cliente_nombre: string | null;
  cliente_cedula: string | null;
  tasa_cambio_dia: number;
};

// Historial de abonos/pagos de crédito ya recibidos de clientes — separado
// de "Por cobrar" (que solo muestra la deuda pendiente), para poder
// revisar quién pagó qué y cuándo, con el mismo criterio que "Facturas
// pagadas" del lado de proveedores.
function CreditosPagados({ esAdmin }: { esAdmin: boolean }) {
  const [cobros, setCobros] = useState<CreditoPagado[]>([]);
  const [busqueda, setBusqueda] = useState("");
  const [detalleAbierto, setDetalleAbierto] = useState<string | null>(null);
  const [itemsDetalle, setItemsDetalle] = useState<FacturaVentaItemDetalle[]>([]);

  async function cargar() {
    const db = await getDb();
    const term = busqueda.trim();
    const rows = await db.select<CreditoPagado[]>(
      `SELECT c.id, c.venta_id, c.monto_usd, c.monto_bs, c.metodo, c.created_at,
              v.numero_ticket, v.cliente_nombre, v.cliente_cedula, v.tasa_cambio_dia
       FROM cobros_cliente c JOIN ventas v ON v.id = c.venta_id
       WHERE ${sqlSinAcentos("v.cliente_nombre")} LIKE $1 OR v.cliente_cedula LIKE $2
       ORDER BY c.created_at DESC LIMIT 200`,
      [`%${normalizarTexto(term)}%`, `%${term}%`]
    );
    setCobros(rows);
  }

  useEffect(() => {
    const timer = setTimeout(cargar, 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busqueda]);

  // El detalle es de la VENTA (todos sus productos), no solo de este abono
  // puntual — una venta a crédito puede haberse pagado de a poco, con
  // varias filas acá para la misma factura.
  async function toggleDetalle(c: CreditoPagado) {
    if (detalleAbierto === c.id) {
      setDetalleAbierto(null);
      setItemsDetalle([]);
      return;
    }
    setDetalleAbierto(c.id);
    const db = await getDb();
    const itemsRows = await db.select<FacturaVentaItemDetalle[]>(
      `SELECT p.nombre as producto_nombre, vi.cantidad, vi.precio_unit_bs, vi.subtotal_bs
       FROM venta_items vi JOIN productos p ON p.id = vi.producto_id
       WHERE vi.venta_id = $1`,
      [c.venta_id]
    );
    setItemsDetalle(itemsRows);
  }

  // Corrige el método de pago de un abono ya registrado — el caso típico
  // es el mismo que en Facturas: la caja marcó "punto de venta" por error
  // cuando fue biopago. Solo admin (ver el filtro esAdmin en el render); el
  // cajero puede ver el historial completo pero no tocar el método.
  async function actualizarMetodo(cobroId: string, metodo: string) {
    const db = await getDb();
    await db.execute("UPDATE cobros_cliente SET metodo = $1 WHERE id = $2", [metodo || null, cobroId]);
    await cargar();
  }

  const totalUsd = cobros.reduce((acc, c) => acc + c.monto_usd, 0);

  return (
    <div className="card">
      <div className="form-row" style={{ alignItems: "center", justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>Créditos pagados por clientes</h2>
        <button type="button" className="no-print" onClick={() => window.print()}>
          Imprimir
        </button>
      </div>
      <p className="hint">
        Cada fila es un abono recibido (puede haber varios por la misma venta si se pagó de a
        poco). Últimos {cobros.length} pagos.
      </p>
      <input
        placeholder="Buscar por nombre o cédula del cliente"
        value={busqueda}
        onChange={(e) => setBusqueda(e.target.value)}
        style={{ marginBottom: 10, width: "100%", padding: "8px 10px", border: "1px solid var(--border-input)", borderRadius: 6 }}
      />
      <div className="totales" style={{ marginBottom: 12 }}>
        <strong>Total mostrado: USD {totalUsd.toFixed(2)}</strong>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Cliente</th>
              <th>Cédula</th>
              <th>Ticket</th>
              <th>Método</th>
              <th>Monto USD</th>
              <th>Monto Bs</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {cobros.map((c) => (
              <Fragment key={c.id}>
                <tr>
                  <td>{new Date(c.created_at).toLocaleString("es-VE")}</td>
                  <td>{c.cliente_nombre ?? "—"}</td>
                  <td>{c.cliente_cedula ?? "—"}</td>
                  <td>{c.numero_ticket}</td>
                  <td>
                    {esAdmin ? (
                      <select value={c.metodo ?? ""} onChange={(e) => actualizarMetodo(c.id, e.target.value)}>
                        <option value="">—</option>
                        {METODOS_PAGO.map((m) => (
                          <option key={m} value={m}>
                            {m.split("_").join(" ")}
                          </option>
                        ))}
                        <option value="DESCUENTO_NOMINA">Descuento de nómina</option>
                      </select>
                    ) : (
                      c.metodo?.split("_").join(" ") ?? "—"
                    )}
                  </td>
                  <td>{c.monto_usd.toFixed(2)}</td>
                  <td>{c.monto_bs.toFixed(2)}</td>
                  <td>
                    <button className="link-btn" onClick={() => toggleDetalle(c)}>
                      {detalleAbierto === c.id ? "ocultar detalle" : "ver detalle"}
                    </button>
                  </td>
                </tr>
                {detalleAbierto === c.id && (
                  <tr>
                    <td colSpan={8}>
                      <table>
                        <thead>
                          <tr>
                            <th>Producto</th>
                            <th>Cant.</th>
                            <th>Precio USD</th>
                            <th>Subtotal USD</th>
                          </tr>
                        </thead>
                        <tbody>
                          {itemsDetalle.map((it, i) => (
                            <tr key={i}>
                              <td>{it.producto_nombre}</td>
                              <td>{it.cantidad}</td>
                              <td>{(it.precio_unit_bs / c.tasa_cambio_dia).toFixed(2)}</td>
                              <td>{(it.subtotal_bs / c.tasa_cambio_dia).toFixed(2)}</td>
                            </tr>
                          ))}
                          {itemsDetalle.length === 0 && (
                            <tr>
                              <td colSpan={4} className="empty">
                                Sin ítems.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {cobros.length === 0 && (
              <tr>
                <td colSpan={8} className="empty">
                  No hay créditos pagados todavía.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Solo aparece al imprimir. */}
      <div className="imprimible">
        <h2>Créditos pagados por clientes</h2>
        <p>Impreso el {new Date().toLocaleString("es-VE")}</p>
        <table>
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Cliente</th>
              <th>Cédula</th>
              <th>Ticket</th>
              <th>Método</th>
              <th>Monto USD</th>
              <th>Monto Bs</th>
            </tr>
          </thead>
          <tbody>
            {cobros.map((c) => (
              <tr key={c.id}>
                <td>{new Date(c.created_at).toLocaleString("es-VE")}</td>
                <td>{c.cliente_nombre ?? "—"}</td>
                <td>{c.cliente_cedula ?? "—"}</td>
                <td>{c.numero_ticket}</td>
                <td>{c.metodo?.split("_").join(" ") ?? "—"}</td>
                <td>{c.monto_usd.toFixed(2)}</td>
                <td>{c.monto_bs.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function Cuentas({
  config,
  esAdmin,
  subInicial,
}: {
  config: ConfigRow;
  esAdmin: boolean;
  // Para llegar directo a "por cobrar" o "por pagar" desde afuera (ej. un
  // clic en un consejo del Asistente Kax) en vez de caer siempre en
  // "cobrar" — ver AsistenteLateral.tsx y App.tsx.
  subInicial?: "cobrar" | "pagar";
}) {
  const [sub, setSub] = useState<"cobrar" | "cobrados" | "pagar" | "pagadas" | "delivery">(subInicial ?? "cobrar");

  // El cajero ve las cuentas por cobrar de clientes y el historial de
  // créditos pagados (puede consultarlo, pero no corregir el método de
  // pago — ver el filtro esAdmin dentro de CreditosPagados). Lo que se le
  // debe a los proveedores sigue siendo solo administrativo.
  if (!esAdmin) {
    return (
      <div>
        <div className="tabs no-print" style={{ marginBottom: 16 }}>
          <button className={sub === "cobrar" ? "tab-activo" : ""} onClick={() => setSub("cobrar")}>
            Por cobrar (clientes)
          </button>
          <button className={sub === "cobrados" ? "tab-activo" : ""} onClick={() => setSub("cobrados")}>
            Créditos pagados
          </button>
        </div>
        {sub === "cobrar" && <CuentasPorCobrar config={config} esAdmin={false} />}
        {sub === "cobrados" && <CreditosPagados esAdmin={false} />}
      </div>
    );
  }

  return (
    <div>
      <div className="tabs no-print" style={{ marginBottom: 16 }}>
        <button className={sub === "cobrar" ? "tab-activo" : ""} onClick={() => setSub("cobrar")}>
          Por cobrar (clientes)
        </button>
        <button className={sub === "cobrados" ? "tab-activo" : ""} onClick={() => setSub("cobrados")}>
          Créditos pagados
        </button>
        <button className={sub === "pagar" ? "tab-activo" : ""} onClick={() => setSub("pagar")}>
          Por pagar (proveedores)
        </button>
        <button className={sub === "pagadas" ? "tab-activo" : ""} onClick={() => setSub("pagadas")}>
          Pagadas (proveedores)
        </button>
        <button className={sub === "delivery" ? "tab-activo" : ""} onClick={() => setSub("delivery")}>
          Comisiones delivery
        </button>
      </div>
      {sub === "cobrar" && <CuentasPorCobrar config={config} esAdmin={esAdmin} />}
      {sub === "cobrados" && <CreditosPagados esAdmin={esAdmin} />}
      {sub === "pagar" && <CuentasPorPagar config={config} />}
      {sub === "pagadas" && <FacturasPagadas />}
      {sub === "delivery" && <ComisionesDelivery />}
    </div>
  );
}
