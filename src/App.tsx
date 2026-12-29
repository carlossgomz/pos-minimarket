import { useEffect, useRef, useState } from "react";
import { useSondeoVisible } from "./useSondeoVisible";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { check, Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { getVersion } from "@tauri-apps/api/app";
import { open } from "@tauri-apps/plugin-shell";
import { getDb } from "./db";
import { ConfigRow, RevisionFactura, Usuario, Vendedor, VentaItemStockPendiente } from "./types";
import ConfiguracionSync from "./screens/ConfiguracionSync";
import Venta from "./screens/Venta";
import Inventario from "./screens/Inventario";
import Movimientos from "./screens/Movimientos";
import Compras from "./screens/Compras";
import Cuentas from "./screens/Cuentas";
import CuadreCaja from "./screens/CuadreCaja";
import Clientes from "./screens/Clientes";
import Proveedores from "./screens/Proveedores";
import Reportes from "./screens/Reportes";
import Estadisticas from "./screens/Estadisticas";
import Facturas from "./screens/Facturas";
import Usuarios from "./screens/Usuarios";
import Login from "./screens/Login";
import Novedades from "./screens/Novedades";
import ActualizacionDisponible from "./screens/ActualizacionDisponible";
import Notificaciones, { NotificacionItem } from "./screens/Notificaciones";
import PendientesCodigoBarras from "./screens/PendientesCodigoBarras";
import StockPendiente from "./screens/StockPendiente";
import RevisionesFactura from "./screens/RevisionesFactura";
import Configuracion from "./screens/Configuracion";
import AsistenteLateral from "./AsistenteLateral";
import { DestinoConsejo } from "./asistente";
import logo from "./assets/logo.png";
import { Cargando } from "./Cargando";

type Tab =
  | "venta"
  | "inventario"
  | "movimientos"
  | "compras"
  | "cuentas"
  | "cuadre"
  | "clientes"
  | "proveedores"
  | "reportes"
  | "estadisticas"
  | "facturas"
  | "usuarios";

// El cajero solo ve estas secciones — compras, proveedores, reportes y
// usuarios siguen siendo solo para admin. Se filtra acá, en el frontend,
// no hay bases de datos separadas: es el mismo archivo .db para los dos
// roles.
const SECCIONES_CAJERO = new Set<Tab>(["venta", "facturas", "clientes", "cuentas", "inventario", "cuadre"]);

// Tema claro/oscuro — se guarda en localStorage (por PC, no por usuario:
// no tiene sentido que cambie de tema al cerrar sesión). Por defecto queda
// en oscuro: la pantalla clara resultó demasiado brillante para uso
// prolongado en la tienda.
const TEMA_KEY = "pos-tema";
function temaGuardado(): "claro" | "oscuro" {
  const v = localStorage.getItem(TEMA_KEY);
  return v === "claro" ? "claro" : "oscuro";
}

export default function App() {
  const [tab, setTab] = useState<Tab>("venta");
  const [tema, setTema] = useState<"claro" | "oscuro">(temaGuardado);
  useEffect(() => {
    document.documentElement.dataset.theme = tema;
    localStorage.setItem(TEMA_KEY, tema);
  }, [tema]);

  // Si alguien abre Kaxa mientras ya está corriendo en este equipo, el
  // plugin de instancia única (ver lib.rs) cierra ese segundo proceso solo
  // y trae al frente la ventana que ya estaba abierta — esto solo avisa
  // por qué no se abrió nada nuevo.
  useEffect(() => {
    const unlistenPromise = listen("instancia-duplicada", () => {
      alert("Kaxa ya está abierto en este equipo — revisa la ventana que ya está abierta.");
    });
    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  const [config, setConfig] = useState<ConfigRow | null>(null);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // null = todavía no se sabe; false = falta configurar este dispositivo
  // (primera vez en esta PC); true = ya tiene sync-config.json y puede
  // hablar con la base compartida.
  const [configSyncLista, setConfigSyncLista] = useState<boolean | null>(null);

  // Sin persistir entre reinicios de la app a propósito — como un POS
  // físico, cada quien entra con su usuario al empezar su turno.
  const [usuarioActual, setUsuarioActual] = useState<Usuario | null>(null);

  const [vendedores, setVendedores] = useState<Vendedor[]>([]);
  const [mostrarConfiguracion, setMostrarConfiguracion] = useState(false);
  const [mostrarNuevoVendedor, setMostrarNuevoVendedor] = useState(false);
  const [nombreNuevoVendedor, setNombreNuevoVendedor] = useState("");

  // Indicador de conexión: se consulta cada 10s. null mientras no se ha
  // podido preguntar todavía (recién arrancando).
  const [estadoConexion, setEstadoConexion] = useState<{ en_linea: boolean; pendientes: number } | null>(null);

  // Aviso de productos sin código de barras real (creados desde una
  // factura de compra) — visible en el encabezado desde CUALQUIER
  // sección, para cualquier rol, porque el cajero (quien está físicamente
  // en la tienda con el escáner) no tiene acceso a Inventario.
  const [pendientesCodigo, setPendientesCodigo] = useState(0);
  const [mostrarPendientesCodigo, setMostrarPendientesCodigo] = useState(false);

  // Actualización de la app (ver .github/workflows/release.yml): se
  // revisa una vez al arrancar — el momento natural para aplicarla es
  // cuando se reabre la app, no hace falta revisar en caliente todo el
  // rato mientras está abierta.
  const [actualizacion, setActualizacion] = useState<Update | null>(null);
  const [instalando, setInstalando] = useState(false);
  const [errorActualizacion, setErrorActualizacion] = useState<string | null>(null);
  // Porcentaje de la descarga en curso (0-100) o null si todavía no se
  // sabe el tamaño total — ver instalarActualizacion.
  const [progresoDescarga, setProgresoDescarga] = useState<number | null>(null);

  // Versión que el usuario eligió saltar en la ventana de "actualización
  // disponible" — se guarda para no volver a interrumpirlo con la misma
  // versión, pero el botoncito del header sigue disponible por si cambia
  // de opinión más tarde.
  const ACTUALIZACION_SALTADA_KEY = "pos-actualizacion-saltada";
  const [actualizacionSaltada, setActualizacionSaltada] = useState<string | null>(() =>
    localStorage.getItem(ACTUALIZACION_SALTADA_KEY)
  );
  function saltarActualizacion() {
    if (!actualizacion) return;
    localStorage.setItem(ACTUALIZACION_SALTADA_KEY, actualizacion.version);
    setActualizacionSaltada(actualizacion.version);
  }

  // "Qué hay de nuevo": antes se guardaba un aviso en localStorage justo
  // antes de reiniciar para instalar, y solo se mostraba si ESE reinicio
  // en particular salía bien — si el admin instalaba el .exe a mano (sin
  // pasar por el botón de acá adentro), o si el proceso se cerraba de
  // una forma que no dejaba terminar ese paso, la ventanita simplemente
  // no aparecía nunca para esa versión. Ahora en cambio compara la
  // versión que está corriendo AHORA contra la última que ya se mostró
  // (guardada en localStorage) - no importa cómo se instaló la
  // actualización, si difieren busca las notas de esa versión en GitHub
  // y las muestra. Se revisa una vez al entrar y de nuevo cada 30
  // minutos (igual que el chequeo de actualizaciones de arriba), así una
  // instalación que quedó abierta mucho tiempo también se entera.
  const NOVEDADES_VISTAS_KEY = "pos-novedades-version-vista";
  const [novedades, setNovedades] = useState<{ version: string; body: string } | null>(null);
  useEffect(() => {
    if (!configSyncLista) return;
    let cancelado = false;
    async function revisarNovedades() {
      try {
        const versionActual = await getVersion();
        if (localStorage.getItem(NOVEDADES_VISTAS_KEY) === versionActual) return;
        const resp = await fetch(`https://api.github.com/repos/carlossgomz/pos-minimarket/releases/tags/v${versionActual}`);
        if (!resp.ok) return; // sin red, o el release de esta versión no está publicado (todavía) con ese tag
        const data = await resp.json();
        if (!cancelado) {
          setNovedades({ version: versionActual, body: data.body ?? "" });
        }
      } catch {
        // sin red - se reintenta solo en el próximo ciclo de 30 minutos
      }
    }
    revisarNovedades();
    const id = setInterval(revisarNovedades, 30 * 60 * 1000);
    return () => {
      cancelado = true;
      clearInterval(id);
    };
  }, [configSyncLista]);
  function cerrarNovedades() {
    if (novedades) localStorage.setItem(NOVEDADES_VISTAS_KEY, novedades.version);
    setNovedades(null);
  }

  // silencioso=true para el refresco periódico de más abajo: si Turso
  // falla un segundo por lo que sea, no tiene sentido tumbar toda la
  // pantalla con la de "Error al cargar la configuración" en medio de una
  // venta — simplemente se reintenta en el próximo ciclo.
  async function cargarConfig(silencioso = false) {
    try {
      const db = await getDb();
      const rows = await db.select<ConfigRow[]>(
        "SELECT tasa_cambio_dia, nombre_negocio, rif_negocio, direccion_negocio, telefono_negocio, prefijo_caja, proximo_numero_ticket, vendedor_actual_id, gemini_api_key, delivery_api_url, logo_base64 FROM config WHERE id = 1"
      );
      setConfig(rows[0] ?? null);
    } catch (e) {
      if (!silencioso) setError(String(e));
    } finally {
      if (!silencioso) setCargando(false);
    }
  }

  // La tasa del día (y el resto de config) se guarda en una sola fila
  // compartida por todas las PCs de la tienda — sin esto, una PC que ya
  // estaba abierta cuando otra cambió la tasa se quedaba vendiendo con la
  // tasa vieja hasta que alguien reiniciara el programa (pasó de verdad:
  // ventas registradas con una tasa desactualizada). Cada 20s, igual que
  // el resto de los avisos de fondo de esta pantalla.
  useSondeoVisible(() => cargarConfig(true), 20_000, configSyncLista, false);

  async function cargarVendedores() {
    const db = await getDb();
    const rows = await db.select<Vendedor[]>(
      "SELECT id, nombre, activo FROM vendedores WHERE activo = 1 ORDER BY nombre"
    );
    setVendedores(rows);
  }

  useEffect(() => {
    invoke<boolean>("tiene_config_sync").then((lista) => {
      setConfigSyncLista(lista);
      if (lista) {
        cargarConfig();
        cargarVendedores();
      } else {
        setCargando(false);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function alTerminarConfigSync() {
    setConfigSyncLista(true);
    setCargando(true);
    await cargarConfig();
    await cargarVendedores();
  }

  useEffect(() => {
    if (!configSyncLista) return;
    let cancelado = false;
    async function consultar() {
      try {
        const r = await invoke<{ en_linea: boolean; pendientes: number }>("estado_conexion");
        if (!cancelado) setEstadoConexion(r);
      } catch {
        // el comando en sí falló (no la conexión a Turso) — se reintenta
        // en el próximo ciclo, no vale la pena mostrar un error acá.
      }
    }
    consultar();
    const id = setInterval(consultar, 10_000);
    return () => {
      cancelado = true;
      clearInterval(id);
    };
  }, [configSyncLista]);

  // De la caché local (refrescada cada 60s, ver offline.rs), no de Turso —
  // este aviso no necesita el dato al segundo, y así el sondeo cada 20s de
  // esta pantalla (siempre montada mientras la app está abierta) no le
  // cuesta ni una fila leída a Turso. El aviso puede tardar hasta ~1 min
  // más en aparecer/desaparecer; ver cargarPendientesCodigoInstante para
  // cuando SÍ hace falta que desaparezca al instante.
  async function cargarPendientesCodigo() {
    try {
      const db = await getDb();
      const rows = await db.selectRapido<{ n: number }[]>(
        "SELECT COUNT(*) as n FROM productos WHERE codigo_barra LIKE 'SINCOD-%'"
      );
      setPendientesCodigo(rows[0]?.n ?? 0);
    } catch {
      // si falla (ej. sin conexión y todavía sin caché), se reintenta solo
    }
  }

  // Versión contra Turso en vivo — solo para el momento justo en que el
  // admin le asigna un código a un producto desde PendientesCodigoBarras,
  // así el contador le desaparece de encima al instante en vez de esperar
  // al próximo refresco de caché.
  async function cargarPendientesCodigoInstante() {
    try {
      const db = await getDb();
      const rows = await db.select<{ n: number }[]>(
        "SELECT COUNT(*) as n FROM productos WHERE codigo_barra LIKE 'SINCOD-%'"
      );
      setPendientesCodigo(rows[0]?.n ?? 0);
    } catch {
      // si falla, se reintenta solo en el próximo ciclo
    }
  }

  useSondeoVisible(cargarPendientesCodigo, 20_000, configSyncLista);

  // Aviso de productos en 1 unidad o agotados — solo para admins (el
  // cajero no tiene acceso a Inventario para hacer algo con esto). A
  // pedido explícito, ya no cuenta el "stock bajo" por mínimo configurable
  // (generaba demasiado ruido) — solo los casos duros: 0 o 1 unidad.
  const [productosStockBajo, setProductosStockBajo] = useState(0);
  const [abrirInventarioFiltrado, setAbrirInventarioFiltrado] = useState(false);

  // A qué sub-pestaña de Cuentas ir si el Asistente Kax manda para allá
  // (ver AsistenteLateral.tsx) — Cuentas no queda montado permanentemente,
  // así que un simple valor inicial alcanza sin necesitar un useEffect.
  const [cuentasSubInicial, setCuentasSubInicial] = useState<"cobrar" | "pagar">("cobrar");
  function alNavegarDesdeAsistente(destino: DestinoConsejo) {
    if (destino === "cuentas-cobrar") {
      setCuentasSubInicial("cobrar");
      setTab("cuentas");
    } else if (destino === "cuentas-pagar") {
      setCuentasSubInicial("pagar");
      setTab("cuentas");
    } else if (destino === "inventario") {
      setTab("inventario");
    }
  }

  // De la caché local, no de Turso — mismo motivo que cargarPendientesCodigo
  // más arriba: este aviso no necesita el dato al segundo.
  async function cargarProductosStockBajo() {
    try {
      const db = await getDb();
      const rows = await db.selectRapido<{ n: number }[]>(
        "SELECT COUNT(*) as n FROM productos WHERE activo = 1 AND ignora_alerta_stock = 0 AND stock_actual <= 1"
      );
      setProductosStockBajo(rows[0]?.n ?? 0);
    } catch {
      // si falla, se reintenta solo en el próximo ciclo
    }
  }

  useSondeoVisible(cargarProductosStockBajo, 20_000, configSyncLista && usuarioActual?.rol === "ADMIN");

  // Ventas cobradas con más cantidad de un producto de la que había en
  // stock (ver comandos::listar_ventas_stock_pendiente) — a diferencia del
  // aviso de "stock bajo" de arriba, este SÍ es visible para el cajero
  // (filtrado a sus propias ventas más abajo, junto a esAdmin): tiene que
  // enterarse de que quedó algo pendiente de explicar, aunque no pueda
  // cerrarlo él mismo.
  const [stockPendiente, setStockPendiente] = useState<VentaItemStockPendiente[]>([]);
  const [mostrarStockPendiente, setMostrarStockPendiente] = useState(false);
  const [errorStockPendiente, setErrorStockPendiente] = useState<string | null>(null);

  // Esta lista trae TODAS las ventas sin revisar, y Turso cobra ~4 filas
  // leídas por cada una. Con miles acumuladas, pedirla cada 20s agotó el
  // cupo mensual de un cliente (As de Oro, 2026-12-29: 3.038 sin revisar =
  // ~12.000 filas por consulta). Por eso el sondeo solo la vuelve a pedir
  // si pasaron 5 min Y cambió algo (cambios_cache cuesta 1 fila; toda venta
  // la mueve al descontar stock), o si pasó 1 hora. forzar = true es para
  // cuando se acaba de guardar una nota o cerrar un caso en esta PC.
  const ultimaCargaStock = useRef<{ version: number | null; ts: number } | null>(null);

  async function cargarStockPendiente(forzar = false) {
    try {
      const previa = ultimaCargaStock.current;
      const edad = previa ? Date.now() - previa.ts : Infinity;
      if (!forzar && edad < 5 * 60_000) return;
      let version: number | null = null;
      try {
        const db = await getDb();
        const filas = await db.select<{ version: number }[]>("SELECT version FROM cambios_cache WHERE id = 1");
        version = filas[0]?.version ?? null;
      } catch {
        // base sin cambios_cache (Básico) o sin conexión: decide solo el tiempo
      }
      if (!forzar && edad < 60 * 60_000 && (version === null || version === previa?.version)) return;
      setStockPendiente(await invoke<VentaItemStockPendiente[]>("listar_ventas_stock_pendiente"));
      ultimaCargaStock.current = { version, ts: Date.now() };
      setErrorStockPendiente(null);
    } catch (e) {
      // antes esto quedaba en silencio total — ahora se guarda el error
      // para mostrarlo en la campanita, así no queda invisible si falla.
      setErrorStockPendiente(String(e));
    }
  }

  useSondeoVisible(() => cargarStockPendiente(), 20_000, configSyncLista && Boolean(usuarioActual));

  // Facturas que un cajero marcó para que un admin las revise (ej. "Esta
  // factura está duplicada por favor revisar") — solo avisa a los admins,
  // igual que el aviso de stock bajo de arriba.
  const [revisionesFactura, setRevisionesFactura] = useState<RevisionFactura[]>([]);
  const [mostrarRevisionesFactura, setMostrarRevisionesFactura] = useState(false);
  const [ventaIdAbrirEnFacturas, setVentaIdAbrirEnFacturas] = useState<string | null>(null);

  async function cargarRevisionesFactura() {
    try {
      setRevisionesFactura(await invoke<RevisionFactura[]>("listar_facturas_en_revision"));
    } catch {
      // si falla, se reintenta solo en el próximo ciclo
    }
  }

  useSondeoVisible(cargarRevisionesFactura, 20_000, configSyncLista && usuarioActual?.rol === "ADMIN");

  // Pedidos de delivery recién llegados sin revisar (ver delivery.rs, tarea
  // de fondo cada ~30s) — visible para CUALQUIER rol logueado (admin y
  // cajero): quien esté físicamente en la tienda tiene que enterarse,
  // aunque solo el admin pueda entrar al panel de la delivery-app a
  // resolverlo desde ahí.
  const [pedidosDeliveryPendientes, setPedidosDeliveryPendientes] = useState(0);

  // Alarma de tres tonos agudos con Web Audio (sin archivo de audio que
  // empaquetar) — más urgente que un simple beep para que se note en el
  // ruido de la tienda.
  function reproducirAlarmaPedido() {
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      const ahora = ctx.currentTime;
      [0, 0.22, 0.44].forEach((offset) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "square";
        osc.frequency.value = 1046.5; // C6 — agudo, corta bien el ruido de fondo
        gain.gain.setValueAtTime(0.0001, ahora + offset);
        gain.gain.exponentialRampToValueAtTime(0.4, ahora + offset + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, ahora + offset + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ahora + offset);
        osc.stop(ahora + offset + 0.2);
      });
    } catch {
      // si el navegador bloquea audio (ej. sin interacción previa), no pasa nada
    }
  }

  async function cargarPedidosDeliveryPendientes() {
    try {
      setPedidosDeliveryPendientes(await invoke<number>("obtener_pedidos_delivery_pendientes"));
    } catch {
      // si falla, se reintenta solo en el próximo ciclo
    }
  }

  useEffect(() => {
    if (!configSyncLista || !usuarioActual) return;
    cargarPedidosDeliveryPendientes();
    // Cada 5s, igual que la tarea de fondo en Rust que llena este dato —
    // el aviso de pedido pendiente tiene que sentirse casi inmediato.
    const id = setInterval(cargarPedidosDeliveryPendientes, 5_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configSyncLista, usuarioActual]);

  // Repite la alarma cada ~4s MIENTRAS haya al menos un pedido pendiente
  // (no una sola vez) — se calla sola en cuanto el conteo vuelve a 0, que
  // es exactamente cuando el pedido pasó de PENDIENTE_VERIFICACION a
  // ESPERANDO_PAGO (o se descartó) del lado de la delivery-app. Depende
  // del booleano ">0", no del número exacto, para no reiniciar el
  // intervalo (y el beep inmediato) cada vez que cambia la cantidad
  // mientras sigue sonando.
  const hayPedidosPendientes = pedidosDeliveryPendientes > 0;
  useEffect(() => {
    if (!hayPedidosPendientes) return;
    reproducirAlarmaPedido();
    const id = setInterval(reproducirAlarmaPedido, 4_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hayPedidosPendientes]);

  useEffect(() => {
    if (!configSyncLista) return;
    // Antes se revisaba una sola vez al arrancar — si publicabas una
    // versión nueva con la caja ya abierta, no se enteraba hasta cerrar y
    // volver a abrir. Ahora revisa de nuevo cada rato mientras sigue
    // abierta, así el aviso de actualización aparece solo.
    function verificarActualizacion() {
      check()
        .then((update) => setActualizacion(update))
        .catch(() => {
          // sin internet o el endpoint no respondió — no es un error para
          // mostrarle al usuario, simplemente no hay forma de saber si hay
          // una versión nueva en este momento
        });
    }
    verificarActualizacion();
    const id = setInterval(verificarActualizacion, 30 * 60 * 1000);
    return () => clearInterval(id);
  }, [configSyncLista]);

  // El instalador baja el archivo entero (~290MB) de una sola pasada, sin
  // reanudar - un corte breve de la conexión en cualquier punto de esos
  // varios minutos alcanza para que falle con un error de "no se pudo
  // decodificar la respuesta". La mayoría de esos cortes son momentáneos,
  // así que antes de rendirse y pedirle al usuario que reintente a mano,
  // se reintenta solo unas pocas veces con una pausa corta entre cada una.
  const MAX_INTENTOS_INSTALAR = 3;
  // Si la conexión se corta a medias, downloadAndInstall() puede quedarse
  // colgado sin nunca resolver ni rechazar (el navegador sigue "esperando
  // datos" indefinidamente) - antes eso dejaba "Instalando…" en pantalla
  // sin ningún aviso de que algo estaba mal. Si pasan 45s sin que llegue
  // NINGÚN byte nuevo, se da por colgada y se corta la espera para poder
  // reintentar, en vez de esperar para siempre.
  const SIN_AVANCE_LIMITE_MS = 45_000;
  async function instalarActualizacion(intento = 1) {
    if (!actualizacion) return;
    setInstalando(true);
    setErrorActualizacion(null);
    setProgresoDescarga(0);

    let totalBytes = 0;
    let descargados = 0;
    let ultimoAvance = Date.now();
    let vigilante = 0;

    const promesaColgada = new Promise<never>((_, reject) => {
      vigilante = window.setInterval(() => {
        if (Date.now() - ultimoAvance > SIN_AVANCE_LIMITE_MS) {
          reject(new Error("La descarga se quedó sin avanzar por más de 45 segundos — probablemente se cortó la conexión."));
        }
      }, 2_000);
    });

    try {
      await Promise.race([
        actualizacion.downloadAndInstall((evento) => {
          if (evento.event === "Started") {
            totalBytes = evento.data.contentLength ?? 0;
            ultimoAvance = Date.now();
          } else if (evento.event === "Progress") {
            descargados += evento.data.chunkLength;
            ultimoAvance = Date.now();
            setProgresoDescarga(totalBytes > 0 ? Math.min(99, Math.round((descargados / totalBytes) * 100)) : null);
          } else if (evento.event === "Finished") {
            setProgresoDescarga(100);
          }
        }),
        promesaColgada,
      ]);
      window.clearInterval(vigilante);
      await relaunch();
    } catch (e) {
      window.clearInterval(vigilante);
      if (intento < MAX_INTENTOS_INSTALAR) {
        setTimeout(() => instalarActualizacion(intento + 1), 5_000);
        return;
      }
      setErrorActualizacion(`No se pudo instalar la actualización después de ${MAX_INTENTOS_INSTALAR} intentos: ${String(e)}`);
      setInstalando(false);
      setProgresoDescarga(null);
    }
  }

  async function actualizarTasa(nuevaTasa: number) {
    const db = await getDb();
    await db.execute("UPDATE config SET tasa_cambio_dia = $1 WHERE id = 1", [nuevaTasa]);
    await cargarConfig();
  }

  async function seleccionarVendedor(id: string) {
    const db = await getDb();
    await db.execute("UPDATE config SET vendedor_actual_id = $1 WHERE id = 1", [id || null]);
    await cargarConfig();
  }

  async function crearVendedor() {
    if (!nombreNuevoVendedor.trim()) return;
    const db = await getDb();
    const id = crypto.randomUUID();
    await db.execute("INSERT INTO vendedores (id, nombre) VALUES ($1,$2)", [id, nombreNuevoVendedor.trim()]);
    setNombreNuevoVendedor("");
    setMostrarNuevoVendedor(false);
    await cargarVendedores();
    await seleccionarVendedor(id);
  }

  if (configSyncLista === null) {
    return <Cargando texto="Cargando Kaxa…" pantalla />;
  }

  if (!configSyncLista) {
    return <ConfiguracionSync onListo={alTerminarConfigSync} />;
  }

  if (cargando) {
    return <div className="page">Conectando con la base de datos…</div>;
  }

  if (error || !config) {
    return <div className="page error">Error al cargar la configuración: {error}</div>;
  }

  if (!usuarioActual) {
    return (
      <>
        <Login config={config} onLogin={setUsuarioActual} />
        {novedades && <Novedades novedades={novedades} onCerrar={cerrarNovedades} />}
        {actualizacion && actualizacion.version !== actualizacionSaltada && (
          <ActualizacionDisponible
            version={actualizacion.version}
            notas={actualizacion.body ?? ""}
            instalando={instalando}
            progreso={progresoDescarga}
            error={errorActualizacion}
            onActualizar={instalarActualizacion}
            onSaltar={saltarActualizacion}
          />
        )}
        <div className="marca-dev">hecho por Carloscode_</div>
      </>
    );
  }

  const vendedorActual = vendedores.find((v) => v.id === config.vendedor_actual_id) ?? null;
  const esAdmin = usuarioActual.rol === "ADMIN";

  const TODAS_LAS_PESTANAS: { key: Tab; label: string; icono: string }[] = [
    { key: "venta", label: "Venta", icono: "🛒" },
    { key: "cuentas", label: "Cuentas", icono: "👥" },
    { key: "facturas", label: "Historial de ventas", icono: "🧾" },
    { key: "movimientos", label: "Movimientos", icono: "🔄" },
    { key: "inventario", label: "Inventario", icono: "📦" },
    { key: "cuadre", label: "Cuadre de caja", icono: "🏦" },
    { key: "compras", label: "Compras", icono: "📥" },
    { key: "clientes", label: "Clientes", icono: "🧑‍🤝‍🧑" },
    { key: "proveedores", label: "Proveedores", icono: "🚚" },
    { key: "reportes", label: "Reportes", icono: "📈" },
    { key: "estadisticas", label: "Estadísticas", icono: "📊" },
    { key: "usuarios", label: "Usuarios", icono: "🧑‍💼" },
  ];
  const pestanasVisibles = esAdmin
    ? TODAS_LAS_PESTANAS
    : TODAS_LAS_PESTANAS.filter((p) => SECCIONES_CAJERO.has(p.key));
  // Si el usuario anterior (antes de cerrar sesión) se quedó en una
  // pestaña que este rol no puede ver — p. ej. un cajero entra justo
  // después de que un admin estuvo en "Usuarios" — cae a "venta" en vez de
  // dejar la pantalla en blanco sin ninguna pestaña resaltada.
  const tabEfectivo = pestanasVisibles.some((p) => p.key === tab) ? tab : "venta";

  // Alertas de "housekeeping" agrupadas en la campana de notificaciones —
  // ver Notificaciones.tsx. Los pedidos de delivery pendientes se quedan
  // como botón aparte, son una alerta operativa distinta.
  // El cajero solo ve SUS PROPIAS ventas marcadas (para poder explicar qué
  // pasó); el admin las ve todas (para corregir el inventario y cerrarlas).
  const stockPendienteVisible = esAdmin
    ? stockPendiente
    : stockPendiente.filter((it) => it.vendedor_nombre === usuarioActual.nombre);

  const notificaciones: NotificacionItem[] = [];
  if (pendientesCodigo > 0) {
    notificaciones.push({
      key: "sin-codigo",
      texto: `🏷 ${pendientesCodigo} sin código de barras`,
      color: "var(--warn-text)",
      onClick: () => setMostrarPendientesCodigo(true),
    });
  }
  if (esAdmin && productosStockBajo > 0) {
    notificaciones.push({
      key: "stock-bajo",
      texto: `⚠ ${productosStockBajo} en 1 unidad o agotados`,
      color: "var(--danger-text)",
      onClick: () => {
        setAbrirInventarioFiltrado(true);
        setTab("inventario");
      },
    });
  }
  if (stockPendienteVisible.length > 0) {
    notificaciones.push({
      key: "stock-pendiente",
      texto: `📦 ${stockPendienteVisible.length} venta${stockPendienteVisible.length === 1 ? "" : "s"} con stock por revisar`,
      color: "var(--danger-text)",
      onClick: () => setMostrarStockPendiente(true),
    });
  } else if (errorStockPendiente) {
    notificaciones.push({
      key: "stock-pendiente-error",
      texto: "📦 No se pudo revisar el stock pendiente",
      error: errorStockPendiente,
      onClick: () => {},
    });
  }
  if (esAdmin && revisionesFactura.length > 0) {
    notificaciones.push({
      key: "revisiones-factura",
      texto: `🧾 ${revisionesFactura.length} venta${revisionesFactura.length === 1 ? "" : "s"} por revisar`,
      color: "var(--danger-text)",
      onClick: () => setMostrarRevisionesFactura(true),
    });
  }
  if (actualizacion) {
    notificaciones.push({
      key: "actualizacion",
      texto: instalando
        ? `Instalando… ${progresoDescarga !== null ? `${progresoDescarga}%` : ""}`
        : `⬆ Actualización disponible: v${actualizacion.version}`,
      disabled: instalando,
      error: errorActualizacion,
      onClick: instalarActualizacion,
    });
  }

  return (
    <div className="page">
      <aside className="sidebar">
        <div className="sidebar-marca">
          <img src={config.logo_base64 ?? logo} alt={config.nombre_negocio} className="sidebar-logo" />
          <span className="sidebar-nombre" title={config.nombre_negocio}>{config.nombre_negocio}</span>
          <button
            type="button"
            className="config-btn sidebar-config-btn"
            onClick={() => setMostrarConfiguracion(true)}
            title="Configuración"
            aria-label="Configuración"
          >
            ⚙
          </button>
        </div>
        <nav className="sidebar-nav">
          {pestanasVisibles.map((p) => (
            <button
              key={p.key}
              type="button"
              className={"sidebar-link" + (tabEfectivo === p.key ? " sidebar-link-activo" : "")}
              onClick={() => {
                if (p.key !== "inventario") setAbrirInventarioFiltrado(false);
                setTab(p.key);
              }}
            >
              <span className="sidebar-link-icono">{p.icono}</span>
              {p.label}
            </button>
          ))}
        </nav>
      </aside>
      <div className="contenido-flex">
        <div className="contenido-interior">
      <header className="header">
        <div className="tasa">
          <label>Vendedor</label>
          {!mostrarNuevoVendedor ? (
            <>
              <select
                value={config.vendedor_actual_id ?? ""}
                onChange={(e) =>
                  e.target.value === "__nuevo__" ? setMostrarNuevoVendedor(true) : seleccionarVendedor(e.target.value)
                }
              >
                <option value="">Sin seleccionar</option>
                {vendedores.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.nombre}
                  </option>
                ))}
                <option value="__nuevo__">+ Nuevo vendedor…</option>
              </select>
            </>
          ) : (
            <>
              <input
                placeholder="Nombre del vendedor"
                value={nombreNuevoVendedor}
                onChange={(e) => setNombreNuevoVendedor(e.target.value)}
                style={{ width: 160 }}
                autoFocus
              />
              <button onClick={crearVendedor}>Guardar</button>
              <button className="link-btn" onClick={() => setMostrarNuevoVendedor(false)}>
                cancelar
              </button>
            </>
          )}
          <label>Tasa del día (Bs/$)</label>
          <input
            type="number"
            step="0.01"
            defaultValue={config.tasa_cambio_dia}
            onBlur={(e) => actualizarTasa(Number(e.target.value))}
          />
          <span style={{ color: "var(--text-secondary)" }}>
            {usuarioActual.nombre} · {esAdmin ? "Admin" : "Cajero"}
          </span>
          {estadoConexion && (
            <span style={{ color: estadoConexion.en_linea ? "#2e7d32" : "#c62828", fontWeight: 600 }}>
              ● {estadoConexion.en_linea ? "En línea" : "Sin conexión"}
              {estadoConexion.pendientes > 0 ? ` (${estadoConexion.pendientes} pendiente${estadoConexion.pendientes === 1 ? "" : "s"})` : ""}
            </span>
          )}
          {pedidosDeliveryPendientes > 0 && (
            <button
              type="button"
              className="link-btn"
              style={{ color: "#1a6b8f", fontWeight: 700 }}
              onClick={() => {
                if (esAdmin && config?.delivery_api_url) open(`${config.delivery_api_url}/admin/pedidos`);
              }}
              title={
                esAdmin
                  ? "Abrir los pedidos en la app de delivery"
                  : "Avisa a un admin para que lo revise en la app de delivery"
              }
            >
              📦 {pedidosDeliveryPendientes} pedido{pedidosDeliveryPendientes === 1 ? "" : "s"} de
              delivery pendiente{pedidosDeliveryPendientes === 1 ? "" : "s"}
            </button>
          )}
          <button
            type="button"
            className="tema-btn"
            onClick={() => setTema((t) => (t === "oscuro" ? "claro" : "oscuro"))}
            title="Cambiar entre tema claro y oscuro"
          >
            {tema === "oscuro" ? "☀ Claro" : "🌙 Oscuro"}
          </button>
        </div>
        <div className="header-acciones">
          <Notificaciones items={notificaciones} />
          <button
            className="link-btn boton-cerrar-sesion"
            onClick={() => {
              setUsuarioActual(null);
              setTab("venta");
            }}
          >
            cerrar sesión
          </button>
        </div>
      </header>

      {/* Venta se mantiene siempre montado (solo se oculta con CSS) para
          que los tickets abiertos y el consumo interno del día no se
          pierdan al pasar a otra pestaña — si se desmontara como el resto,
          React tira todo su estado en memoria cada vez que se cambia de
          sección. */}
      <div style={{ display: tabEfectivo === "venta" ? "block" : "none" }}>
        <Venta config={config} vendedor={vendedorActual} onTasaVista={cargarConfig} visible={tabEfectivo === "venta"} />
      </div>
      {/* Estas pantallas también quedan siempre montadas (solo ocultas con
          CSS), mismo criterio que Venta — así una factura de compra a
          medio cargar, un cierre de caja sin guardar, o cualquier filtro
          en curso no se pierden solo por revisar otra pestaña un momento. */}
      <div style={{ display: tabEfectivo === "inventario" ? "block" : "none" }}>
        <Inventario
          config={config}
          esAdmin={esAdmin}
          soloProblemasInicial={abrirInventarioFiltrado}
          visible={tabEfectivo === "inventario"}
        />
      </div>
      {esAdmin && (
        <div style={{ display: tabEfectivo === "movimientos" ? "block" : "none" }}>
          <Movimientos config={config} visible={tabEfectivo === "movimientos"} />
        </div>
      )}
      {esAdmin && (
        <div style={{ display: tabEfectivo === "compras" ? "block" : "none" }}>
          <Compras config={config} onConfigActualizado={cargarConfig} visible={tabEfectivo === "compras"} />
        </div>
      )}
      {tabEfectivo === "cuentas" && <Cuentas config={config} esAdmin={esAdmin} subInicial={cuentasSubInicial} />}
      <div style={{ display: tabEfectivo === "cuadre" ? "block" : "none" }}>
        <CuadreCaja config={config} visible={tabEfectivo === "cuadre"} />
      </div>
      <div style={{ display: tabEfectivo === "clientes" ? "block" : "none" }}>
        <Clientes visible={tabEfectivo === "clientes"} />
      </div>
      {esAdmin && (
        <div style={{ display: tabEfectivo === "proveedores" ? "block" : "none" }}>
          <Proveedores visible={tabEfectivo === "proveedores"} />
        </div>
      )}
      {esAdmin && tabEfectivo === "usuarios" && <Usuarios usuarioActual={usuarioActual} />}
      {esAdmin && tabEfectivo === "reportes" && <Reportes config={config} />}
      {esAdmin && tabEfectivo === "estadisticas" && <Estadisticas config={config} />}
      <div style={{ display: tabEfectivo === "facturas" ? "block" : "none" }}>
        <Facturas
          config={config}
          esAdmin={esAdmin}
          visible={tabEfectivo === "facturas"}
          usuarioNombre={usuarioActual.nombre}
          ventaIdAbrir={ventaIdAbrirEnFacturas}
          onVentaIdAbrirConsumido={() => setVentaIdAbrirEnFacturas(null)}
        />
      </div>

      {mostrarPendientesCodigo && (
        <PendientesCodigoBarras
          onCerrar={() => setMostrarPendientesCodigo(false)}
          onCambio={cargarPendientesCodigoInstante}
        />
      )}
      {mostrarStockPendiente && (
        <StockPendiente
          items={stockPendienteVisible}
          esAdmin={esAdmin}
          onCerrar={() => setMostrarStockPendiente(false)}
          onGuardarNota={async (id, nota) => {
            await invoke("guardar_nota_cajero_stock", { ventaItemId: id, nota });
            await cargarStockPendiente(true);
          }}
          onResolver={async (id) => {
            await invoke("resolver_stock_pendiente", {
              ventaItemId: id,
              adminUsuario: usuarioActual.nombre,
              fechaHora: new Date().toISOString(),
            });
            await cargarStockPendiente(true);
          }}
        />
      )}
      {mostrarRevisionesFactura && (
        <RevisionesFactura
          items={revisionesFactura}
          onCerrar={() => setMostrarRevisionesFactura(false)}
          onVerFactura={(ventaId) => {
            setMostrarRevisionesFactura(false);
            setTab("facturas");
            setVentaIdAbrirEnFacturas(ventaId);
          }}
          onResolver={async (id) => {
            await invoke("resolver_revision_factura", {
              id,
              adminUsuario: usuarioActual.nombre,
              fechaHora: new Date().toISOString(),
            });
            await cargarRevisionesFactura();
          }}
        />
      )}
      {mostrarConfiguracion && (
        <Configuracion
          config={config}
          esAdmin={esAdmin}
          onConfigActualizado={cargarConfig}
          onCerrar={() => setMostrarConfiguracion(false)}
        />
      )}
      {actualizacion && actualizacion.version !== actualizacionSaltada && (
        <ActualizacionDisponible
          version={actualizacion.version}
          notas={actualizacion.body ?? ""}
          instalando={instalando}
          progreso={progresoDescarga}
          error={errorActualizacion}
          onActualizar={instalarActualizacion}
          onSaltar={saltarActualizacion}
        />
      )}
      <AsistenteLateral esAdmin={esAdmin} tasa={config.tasa_cambio_dia} onNavegar={alNavegarDesdeAsistente} />
      <div className="marca-dev">hecho por Carloscode_</div>
        </div>
      </div>
    </div>
  );
}