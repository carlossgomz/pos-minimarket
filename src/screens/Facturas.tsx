import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getDb } from "../db";
import {
  ConfigRow,
  FacturaVentaCompleta,
  FacturaVentaItemDetalle,
  FacturaVentaItemEditable,
  FacturaVentaPagoDetalle,
  FacturaVentaResumen,
  METODOS_PAGO,
  Repartidor,
} from "../types";
import { normalizarTexto, sqlSinAcentos } from "../busqueda";
import { fechaHoraVenezuela } from "../fecha";
import logo from "../assets/logo.png";
import EditorItemsVenta from "./EditorItemsVenta";
import EditorPagosVenta from "./EditorPagosVenta";
import { exportarDatos, FormatoExport } from "../exportarExcel";
import { BotonExportar } from "../BotonExportar";

function hoyISO() {
  return fechaHoraVenezuela().slice(0, 10);
}

export default function Facturas({
  config,
  esAdmin,
  visible,
  usuarioNombre,
  ventaIdAbrir,
  onVentaIdAbrirConsumido,
}: {
  config: ConfigRow;
  esAdmin: boolean;
  visible: boolean;
  usuarioNombre: string;
  // Para abrir una factura puntual desde afuera (ej. desde el aviso de
  // "facturas por revisar" en App.tsx) sin que el admin tenga que buscarla
  // a mano.
  ventaIdAbrir?: string | null;
  onVentaIdAbrirConsumido?: () => void;
}) {
  const [desde, setDesde] = useState(hoyISO());
  const [hasta, setHasta] = useState(hoyISO());
  const [busqueda, setBusqueda] = useState("");
  const [metodoFiltro, setMetodoFiltro] = useState("");
  const [canalFiltro, setCanalFiltro] = useState<"" | "TIENDA" | "DELIVERY">("");
  const [facturas, setFacturas] = useState<FacturaVentaResumen[]>([]);

  const [seleccionada, setSeleccionada] = useState<FacturaVentaCompleta | null>(null);
  const [items, setItems] = useState<FacturaVentaItemDetalle[]>([]);
  const [itemsEditables, setItemsEditables] = useState<FacturaVentaItemEditable[]>([]);
  const [pagos, setPagos] = useState<FacturaVentaPagoDetalle[]>([]);
  const [cobros, setCobros] = useState<{ metodo: string | null; monto_bs: number; created_at: string }[]>([]);
  const [editandoItems, setEditandoItems] = useState(false);
  const [editandoPagos, setEditandoPagos] = useState(false);
  const [mensajeEliminar, setMensajeEliminar] = useState<string | null>(null);
  const [repartidores, setRepartidores] = useState<Repartidor[]>([]);
  const [mostrarRevision, setMostrarRevision] = useState(false);
  const [notaRevision, setNotaRevision] = useState("");
  const [enviandoRevision, setEnviandoRevision] = useState(false);
  const [mensajeRevision, setMensajeRevision] = useState<string | null>(null);

  const detalleRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (seleccionada) detalleRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [seleccionada]);

  useEffect(() => {
    (async () => {
      const db = await getDb();
      setRepartidores(await db.select<Repartidor[]>("SELECT * FROM repartidores WHERE activo = 1 ORDER BY nombre"));
    })();
  }, []);

  async function cargarLista() {
    const db = await getDb();
    const termCrudo = busqueda.trim();
    const term = termCrudo ? `%${termCrudo}%` : "%";
    const termSinAcentos = termCrudo ? `%${normalizarTexto(termCrudo)}%` : "%";
    const params: (string | number)[] = [desde, hasta, term, termSinAcentos];
    let filtroMetodo = "";
    if (metodoFiltro) {
      params.push(metodoFiltro);
      // Union con cobros_cliente: una venta a crédito ya pagada tiene su
      // pago "de verdad" ahí, no en pagos (que para ella siempre dice
      // literal 'CREDITO') — sin esto, filtrar por ej. "Pago móvil" no
      // mostraba los créditos que se terminaron cobrando por pago móvil.
      filtroMetodo = `AND id IN (
        SELECT venta_id FROM pagos WHERE metodo = $${params.length}
        UNION
        SELECT venta_id FROM cobros_cliente WHERE metodo = $${params.length}
      )`;
    }
    let filtroCanal = "";
    if (canalFiltro) {
      params.push(canalFiltro);
      filtroCanal = `AND canal = $${params.length}`;
    }
    // Una venta a crédito ya pagada también debe aparecer si el RANGO
    // filtrado coincide con el día en que se terminó de pagar (no solo el
    // día en que se dio el crédito) — así, si se dio hace 3 días y se pagó
    // hoy, filtrar "hoy" la sigue mostrando. Ver fecha_ultimo_pago abajo.
    const rows = await db.select<FacturaVentaResumen[]>(
      `SELECT id, numero_ticket, fecha_hora, cliente_nombre, cliente_cedula, vendedor_nombre, total_bs, estado, canal, repartidor_id,
              (SELECT MAX(created_at) FROM cobros_cliente WHERE venta_id = ventas.id) as fecha_ultimo_pago,
              (SELECT GROUP_CONCAT(DISTINCT metodo) FROM (
                 SELECT metodo FROM pagos WHERE venta_id = ventas.id AND metodo != 'CREDITO'
                 UNION
                 SELECT metodo FROM cobros_cliente WHERE venta_id = ventas.id
               )) as metodos_pago
       FROM ventas
       WHERE (
         date(fecha_hora) BETWEEN $1 AND $2
         OR (estado = 'CREDITO_PAGADO' AND date((SELECT MAX(created_at) FROM cobros_cliente WHERE venta_id = ventas.id)) BETWEEN $1 AND $2)
       )
         AND (numero_ticket LIKE $3 OR ${sqlSinAcentos("cliente_nombre")} LIKE $4 OR cliente_cedula LIKE $3)
         ${filtroMetodo}
         ${filtroCanal}
       ORDER BY fecha_hora DESC
       LIMIT 200`,
      params
    );
    setFacturas(rows);
  }

  // Exporta exactamente lo que se está viendo en pantalla (mismo rango de
  // fechas y filtros aplicados) — así el Excel coincide con lo que el
  // usuario ya revisó, sin tener que repetir la consulta.
  async function exportarFacturas(formato: FormatoExport) {
    await exportarDatos(formato, `ventas_${desde}_a_${hasta}.xlsx`, [
      {
        nombre: "Ventas",
        columnas: ["Ticket", "Fecha", "Cliente", "Cédula", "Vendedor", "Total Bs", "Método", "Estado", "Canal"],
        filas: facturas.map((f) => [
          f.numero_ticket,
          formatearFechaHora(f.fecha_hora),
          f.cliente_nombre ?? "Consumidor final",
          f.cliente_cedula ?? "",
          f.vendedor_nombre ?? "",
          f.total_bs,
          f.metodos_pago ? f.metodos_pago.split(",").join(", ") : f.estado === "CREDITO_PENDIENTE" ? "Crédito (pendiente)" : "",
          f.estado,
          f.canal,
        ]),
      },
    ]);
  }

  // Debounce — evita una consulta por cada letra tecleada en la búsqueda.
  useEffect(() => {
    const timer = setTimeout(cargarLista, 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desde, hasta, busqueda, metodoFiltro, canalFiltro]);

  // Esta pantalla queda siempre montada (ver App.tsx) — sin esto, la lista
  // quedaba congelada con lo último visto acá, sin mostrar ventas nuevas
  // registradas mientras se estaba en otra pestaña.
  useEffect(() => {
    if (visible) cargarLista();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  async function abrirFactura(id: string) {
    setMostrarRevision(false);
    setNotaRevision("");
    setMensajeRevision(null);
    const db = await getDb();
    const completa = await db.select<FacturaVentaCompleta[]>(
      `SELECT id, numero_ticket, fecha_hora, cliente_nombre, cliente_cedula, cliente_direccion, vendedor_nombre,
              tasa_cambio_dia, subtotal_bs, iva_bs, total_bs, estado, monto_pendiente_usd, canal, repartidor_id,
              (SELECT MAX(created_at) FROM cobros_cliente WHERE venta_id = ventas.id) as fecha_ultimo_pago
       FROM ventas WHERE id = $1`,
      [id]
    );
    setSeleccionada(completa[0] ?? null);
    setEditandoItems(false);
    setEditandoPagos(false);

    const itemRows = await db.select<FacturaVentaItemDetalle[]>(
      `SELECT p.nombre as producto_nombre, vi.cantidad, vi.precio_unit_bs, vi.subtotal_bs
       FROM venta_items vi JOIN productos p ON p.id = vi.producto_id
       WHERE vi.venta_id = $1`,
      [id]
    );
    setItems(itemRows);

    const itemsEditablesRows = await db.select<FacturaVentaItemEditable[]>(
      `SELECT vi.producto_id, p.nombre as producto_nombre, vi.cantidad, vi.precio_unit_bs
       FROM venta_items vi JOIN productos p ON p.id = vi.producto_id
       WHERE vi.venta_id = $1`,
      [id]
    );
    setItemsEditables(itemsEditablesRows);

    const pagoRows = await db.select<FacturaVentaPagoDetalle[]>(
      "SELECT id, metodo, monto_bs, referencia, verificado_admin FROM pagos WHERE venta_id = $1",
      [id]
    );
    setPagos(pagoRows);

    // Para créditos: el método real con el que el cliente pagó vive acá,
    // no en "pagos" (ese siempre dice literal 'CREDITO' para esta venta).
    const cobroRows = await db.select<{ metodo: string | null; monto_bs: number; created_at: string }[]>(
      "SELECT metodo, monto_bs, created_at FROM cobros_cliente WHERE venta_id = $1 ORDER BY created_at",
      [id]
    );
    setCobros(cobroRows);
  }

  useEffect(() => {
    if (!ventaIdAbrir) return;
    abrirFactura(ventaIdAbrir);
    onVentaIdAbrirConsumido?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ventaIdAbrir]);

  // Cualquier usuario (no solo admin) puede pedir que un admin revise una
  // factura — ej. "Esta factura está duplicada por favor revisar". Avisa
  // en la campana de notificaciones de los admins (ver App.tsx).
  async function enviarARevision() {
    if (!seleccionada || !notaRevision.trim()) return;
    setEnviandoRevision(true);
    setMensajeRevision(null);
    try {
      await invoke("enviar_factura_a_revision", {
        id: crypto.randomUUID(),
        ventaId: seleccionada.id,
        nota: notaRevision.trim(),
        usuario: usuarioNombre,
        fechaHora: fechaHoraVenezuela(),
      });
      setNotaRevision("");
      setMostrarRevision(false);
    } catch (e) {
      setMensajeRevision(`No se pudo enviar a revisión: ${String(e)}`);
    } finally {
      setEnviandoRevision(false);
    }
  }

  // Corrige el método de pago (y la referencia) de una venta ya
  // registrada — el caso típico es la caja que por un clic apurado marcó
  // "punto de venta" cuando en realidad fue biopago. El monto no se toca
  // acá: si hace falta cambiar montos, es una venta distinta, no un typo.
  // Solo admin (ver el filtro esAdmin en el render).
  async function actualizarPago(pagoId: string, metodo: string, referencia: string) {
    const db = await getDb();
    await db.execute("UPDATE pagos SET metodo = $1, referencia = $2 WHERE id = $3", [
      metodo,
      referencia.trim() || null,
      pagoId,
    ]);
    if (seleccionada) await abrirFactura(seleccionada.id);
  }

  // Check de "el admin confirmó que este pago móvil sí llegó" — solo
  // aplica a pagos con metodo PAGO_MOVIL, para el cuadre de caja.
  async function marcarVerificado(pagoId: string, verificado: boolean) {
    const db = await getDb();
    await db.execute("UPDATE pagos SET verificado_admin = $1 WHERE id = $2", [verificado ? 1 : 0, pagoId]);
    if (seleccionada) await abrirFactura(seleccionada.id);
  }

  // Quién entregó esta venta de delivery — se puede asignar/cambiar en
  // cualquier momento, tanto para las cargadas por WhatsApp (Venta.tsx) como
  // para las importadas de la app (que llegan sin repartidor, ver
  // delivery.rs). Visible para cajero también (no solo admin) — el cajero
  // es quien suele estar al tanto de a quién se le entregó cada pedido.
  async function asignarRepartidor(repartidorId: string) {
    if (!seleccionada) return;
    const db = await getDb();
    await db.execute("UPDATE ventas SET repartidor_id = $1 WHERE id = $2", [repartidorId || null, seleccionada.id]);
    setSeleccionada({ ...seleccionada, repartidor_id: repartidorId || null });
    await cargarLista();
  }

  // Solo admin (ver el filtro esAdmin en el render). Revierte el stock de
  // cada línea y borra la venta por completo — bloqueada si vino de
  // delivery o si el cliente ya abonó contra ella (ver eliminar_venta en
  // src-tauri/src/comandos.rs).
  async function eliminarFactura() {
    if (!seleccionada) return;
    if (
      !window.confirm(
        `¿Eliminar la venta ${seleccionada.numero_ticket}? Esto revierte el stock y no se puede deshacer.`
      )
    ) {
      return;
    }
    setMensajeEliminar(null);
    try {
      await invoke("eliminar_venta", { ventaId: seleccionada.id });
    } catch (e) {
      setMensajeEliminar(`No se pudo eliminar: ${String(e)}`);
      return;
    }
    setSeleccionada(null);
    await cargarLista();
  }

  function formatearFechaHora(fh: string) {
    const [fecha, hora] = fh.split(" ");
    const [y, m, d] = fecha.split("-");
    const [hh, mm] = (hora ?? "00:00").split(":");
    return `${d}/${m}/${y} ${hh}:${mm}`;
  }

  return (
    <div className="venta-layout">
      <div className="card">
        <h2>Buscar ventas</h2>
        <div className="form-row">
          <label style={{ alignSelf: "center" }}>Desde</label>
          <input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} />
          <label style={{ alignSelf: "center" }}>Hasta</label>
          <input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} />
        </div>
        <div className="form-row">
          <input
            placeholder="Buscar por N° de ticket, cliente o cédula"
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            style={{ flex: 1 }}
          />
          <select value={metodoFiltro} onChange={(e) => setMetodoFiltro(e.target.value)}>
            <option value="">Todos los métodos de pago</option>
            {METODOS_PAGO.map((m) => (
              <option key={m} value={m}>
                {m.split("_").join(" ")}
              </option>
            ))}
            <option value="CREDITO">Crédito</option>
          </select>
          <select value={canalFiltro} onChange={(e) => setCanalFiltro(e.target.value as "" | "TIENDA" | "DELIVERY")}>
            <option value="">Tienda y delivery</option>
            <option value="DELIVERY">Solo delivery</option>
            <option value="TIENDA">Solo tienda (mostrador)</option>
          </select>
          <BotonExportar onExportar={exportarFacturas} disabled={facturas.length === 0} />
        </div>

        <div style={{ maxHeight: 480, overflowY: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Ticket</th>
                <th>Fecha</th>
                <th>Cliente</th>
                <th>Vendedor</th>
                <th>Total Bs</th>
                <th>Método</th>
                <th>Estado</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {facturas.map((f) => (
                <tr key={f.id}>
                  <td>
                    {f.numero_ticket}
                    {f.canal === "DELIVERY" && (
                      <span className="badge badge-ok" style={{ marginLeft: 6 }}>
                        Delivery
                      </span>
                    )}
                  </td>
                  <td>
                    {f.estado === "CREDITO_PAGADO" && f.fecha_ultimo_pago ? (
                      <>
                        <span className="hint" style={{ margin: 0 }}>
                          Crédito otorgado: {formatearFechaHora(f.fecha_hora)}
                        </span>
                        <br />
                        Crédito pagado: {formatearFechaHora(f.fecha_ultimo_pago)}
                      </>
                    ) : (
                      formatearFechaHora(f.fecha_hora)
                    )}
                  </td>
                  <td>{f.cliente_nombre ?? "Consumidor final"}</td>
                  <td>{f.vendedor_nombre ?? "—"}</td>
                  <td>{f.total_bs.toFixed(2)}</td>
                  <td>
                    {f.estado === "CREDITO_PENDIENTE"
                      ? "Crédito (pendiente)"
                      : f.estado === "CREDITO_PAGADO"
                        ? `Crédito → ${f.metodos_pago ? f.metodos_pago.split(",").map((m) => m.split("_").join(" ")).join(", ") : "—"}`
                        : f.metodos_pago
                          ? f.metodos_pago.split(",").map((m) => m.split("_").join(" ")).join(", ")
                          : "—"}
                  </td>
                  <td>{f.estado}</td>
                  <td>
                    <button className="link-btn" onClick={() => abrirFactura(f.id)}>
                      ver
                    </button>
                  </td>
                </tr>
              ))}
              {facturas.length === 0 && (
                <tr>
                  <td colSpan={8} className="empty">
                    Sin ventas en este rango/búsqueda.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card" ref={detalleRef}>
        {!seleccionada ? (
          <p className="hint">Selecciona una venta para ver el detalle.</p>
        ) : (
          <div className="ticket">
            <h2>Venta {seleccionada.numero_ticket}</h2>
            <img src={config.logo_base64 ?? logo} alt={config.nombre_negocio} className="ticket-logo" />
            <p className="ticket-no-fiscal">
              <strong>{config.nombre_negocio}</strong>
              <br />
              Nota de entrega · Documento sin validez fiscal
            </p>
            <p className="ticket-meta">
              {seleccionada.estado === "CREDITO_PAGADO" && seleccionada.fecha_ultimo_pago ? (
                <>
                  Crédito otorgado: {formatearFechaHora(seleccionada.fecha_hora)}
                  <br />
                  Crédito pagado: {formatearFechaHora(seleccionada.fecha_ultimo_pago)}
                </>
              ) : (
                formatearFechaHora(seleccionada.fecha_hora)
              )}
              <br />
              Vendedor: {seleccionada.vendedor_nombre ?? "sin especificar"}
              <br />
              Cliente: {seleccionada.cliente_nombre ? `${seleccionada.cliente_nombre} (${seleccionada.cliente_cedula})` : "Consumidor final"}
              {seleccionada.cliente_direccion && (
                <>
                  <br />
                  Dirección: {seleccionada.cliente_direccion}
                </>
              )}
              <br />
              Estado: {seleccionada.estado}
            </p>
            {seleccionada.canal === "DELIVERY" && (
              <div className="form-row no-print" style={{ alignItems: "center" }}>
                <span style={{ minWidth: 90 }}>Repartidor:</span>
                <select
                  value={seleccionada.repartidor_id ?? ""}
                  onChange={(e) => asignarRepartidor(e.target.value)}
                >
                  <option value="">Sin asignar</option>
                  {repartidores.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.nombre}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="no-print" style={{ marginBottom: 12 }}>
              {!mostrarRevision ? (
                <button type="button" className="link-btn" onClick={() => setMostrarRevision(true)}>
                  Enviar a revisión
                </button>
              ) : (
                <div className="form-row" style={{ alignItems: "flex-start" }}>
                  <textarea
                    className="cant-input"
                    style={{ flex: 1, minHeight: 50 }}
                    placeholder="Ej. Esta venta está duplicada por favor revisar"
                    value={notaRevision}
                    onChange={(e) => setNotaRevision(e.target.value)}
                  />
                  <button type="button" onClick={enviarARevision} disabled={enviandoRevision || !notaRevision.trim()}>
                    {enviandoRevision ? "…" : "Enviar"}
                  </button>
                  <button type="button" className="link-btn" onClick={() => setMostrarRevision(false)}>
                    cancelar
                  </button>
                </div>
              )}
              {mensajeRevision && <p className="error">{mensajeRevision}</p>}
            </div>
            <table>
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>Cant.</th>
                  <th>Precio Bs</th>
                  <th>Subtotal Bs</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => (
                  <tr key={i}>
                    <td>{it.producto_nombre}</td>
                    <td>{it.cantidad}</td>
                    <td>{it.precio_unit_bs.toFixed(2)}</td>
                    <td>{it.subtotal_bs.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {esAdmin && !editandoItems && (
              <button type="button" className="link-btn no-print" onClick={() => setEditandoItems(true)}>
                editar productos de esta venta
              </button>
            )}
            {esAdmin && editandoItems && (
              <div className="no-print">
                <EditorItemsVenta
                  ventaId={seleccionada.id}
                  itemsIniciales={itemsEditables}
                  tasaCambioDia={seleccionada.tasa_cambio_dia}
                  onGuardado={async () => {
                    setEditandoItems(false);
                    await abrirFactura(seleccionada.id);
                    await cargarLista();
                  }}
                  onCancelar={() => setEditandoItems(false)}
                />
              </div>
            )}
            <p>Subtotal: Bs {seleccionada.subtotal_bs.toFixed(2)}</p>
            <p>IVA: Bs {seleccionada.iva_bs.toFixed(2)}</p>
            <p className="ticket-total">
              Total: Bs {seleccionada.total_bs.toFixed(2)}{" "}
              <span style={{ fontWeight: 400, fontSize: 13, color: "var(--text-secondary)" }}>
                (USD {(seleccionada.total_bs / seleccionada.tasa_cambio_dia).toFixed(2)})
              </span>
            </p>
            <div className="no-print">
              {esAdmin && !editandoPagos && (
                <p style={{ marginBottom: 4 }}>
                  Pagos — si la caja se equivocó de método (ej. marcó punto de venta y fue biopago),
                  se corrige acá:
                </p>
              )}
              {pagos.map((p) =>
                p.metodo === "CREDITO" ? (
                  <div key={p.id}>
                    <div className="form-row" style={{ alignItems: "center" }}>
                      <span style={{ minWidth: 140 }}>
                        {cobros.length > 0 ? "Crédito otorgado" : "Crédito pendiente"}
                      </span>
                      <span className="hint" style={{ margin: 0 }}>Bs {p.monto_bs.toFixed(2)}</span>
                    </div>
                    {/* El método real con el que el cliente pagó vive en
                        cobros_cliente, no acá — "pagos" siempre dice
                        literal CREDITO para esta venta, pagada o no. Sin
                        esto, una venta a crédito ya cobrada por ej. pago
                        móvil pasaba desapercibida al revisar por método. */}
                    {cobros.map((c, i) => (
                      <div key={i} className="form-row" style={{ alignItems: "center" }}>
                        <span style={{ minWidth: 140 }}>
                          ↳ Cobrado por {c.metodo ? c.metodo.split("_").join(" ") : "—"}
                        </span>
                        <span className="hint" style={{ margin: 0 }}>
                          Bs {c.monto_bs.toFixed(2)} — {formatearFechaHora(c.created_at)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : esAdmin && !editandoPagos ? (
                  <div key={p.id} className="form-row" style={{ alignItems: "center" }}>
                    <select
                      defaultValue={p.metodo}
                      onChange={(e) => actualizarPago(p.id, e.target.value, p.referencia ?? "")}
                      style={{ minWidth: 140 }}
                    >
                      {METODOS_PAGO.map((m) => (
                        <option key={m} value={m}>
                          {m.split("_").join(" ")}
                        </option>
                      ))}
                    </select>
                    <span className="hint" style={{ margin: 0 }}>Bs {p.monto_bs.toFixed(2)}</span>
                    <input
                      placeholder="Referencia (opcional)"
                      defaultValue={p.referencia ?? ""}
                      onBlur={(e) => actualizarPago(p.id, p.metodo, e.target.value)}
                      style={{ maxWidth: 180 }}
                    />
                    {p.metodo === "PAGO_MOVIL" && (
                      <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={p.verificado_admin === 1}
                          onChange={(e) => marcarVerificado(p.id, e.target.checked)}
                        />
                        Pago móvil verificado
                      </label>
                    )}
                  </div>
                ) : !editandoPagos ? (
                  <div key={p.id} className="form-row" style={{ alignItems: "center" }}>
                    <span style={{ minWidth: 140 }}>{p.metodo.split("_").join(" ")}</span>
                    <span className="hint" style={{ margin: 0 }}>Bs {p.monto_bs.toFixed(2)}</span>
                    {p.metodo === "PAGO_MOVIL" && (
                      <span className={p.verificado_admin === 1 ? "badge badge-ok" : "hint"}>
                        {p.verificado_admin === 1 ? "Verificado ✓" : "Sin verificar"}
                      </span>
                    )}
                  </div>
                ) : null
              )}
              {esAdmin && !editandoPagos && pagos.some((p) => p.metodo !== "CREDITO") && (
                <button type="button" className="link-btn" onClick={() => setEditandoPagos(true)}>
                  dividir o corregir montos de pago
                </button>
              )}
              {esAdmin && editandoPagos && (
                <EditorPagosVenta
                  ventaId={seleccionada.id}
                  pagosIniciales={pagos.filter((p) => p.metodo !== "CREDITO")}
                  tasaCambioDia={config.tasa_cambio_dia}
                  onGuardado={async () => {
                    setEditandoPagos(false);
                    await abrirFactura(seleccionada.id);
                    await cargarLista();
                  }}
                  onCancelar={() => setEditandoPagos(false)}
                />
              )}
            </div>
            <p>Pagos: {pagos.map((p) => `${p.metodo.split("_").join(" ")} Bs ${p.monto_bs.toFixed(2)}`).join(" · ")}</p>
            {seleccionada.monto_pendiente_usd != null && seleccionada.monto_pendiente_usd > 0 && (
              <p className="restante-pendiente">Saldo pendiente: USD {seleccionada.monto_pendiente_usd.toFixed(2)}</p>
            )}
            {mensajeEliminar && <p className="error no-print">{mensajeEliminar}</p>}
            <div className="form-row no-print">
              <button onClick={() => window.print()}>Reimprimir</button>
              <button className="link-btn" onClick={() => setSeleccionada(null)}>
                cerrar
              </button>
              {esAdmin && (
                <button className="link-btn link-btn-danger" onClick={eliminarFactura}>
                  eliminar factura
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
