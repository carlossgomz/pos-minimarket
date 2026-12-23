import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { getDb } from "../db";
import { hashPassword } from "../auth";
import { ConfigRow, Usuario } from "../types";
import { limpiarNotas } from "./Novedades";
import KaxMascota from "../KaxMascota";
import imgVenta from "../assets/login/venta.webp";
import imgReportes from "../assets/login/reportes.webp";
import imgEstadisticas from "../assets/login/estadisticas.webp";

export default function Login({ config, onLogin }: { config: ConfigRow; onLogin: (u: Usuario) => void }) {
  const [usuario, setUsuario] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [entrando, setEntrando] = useState(false);

  // Decoración de la pantalla de inicio de sesión: versión instalada +
  // notas del último release que se instaló, a diferencia de la
  // "Novedades" de App.tsx (esa aparece UNA sola vez, después de entrar,
  // justo tras actualizar) — esto se ve siempre acá, como referencia de
  // qué trae la versión actual.
  const [version, setVersion] = useState<string | null>(null);
  const [notasVersion, setNotasVersion] = useState<string | null>(null);
  useEffect(() => {
    let cancelado = false;
    getVersion()
      .then(async (v) => {
        if (cancelado) return;
        setVersion(v);
        try {
          const resp = await fetch(`https://api.github.com/repos/carlossgomz/pos-minimarket/releases/tags/v${v}`);
          if (!resp.ok || cancelado) return;
          const data = await resp.json();
          setNotasVersion(limpiarNotas(data.body ?? ""));
        } catch {
          // sin red — la tarjeta de novedades simplemente no aparece
        }
      })
      .catch(() => {});
    return () => {
      cancelado = true;
    };
  }, []);

  async function entrar(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!usuario.trim() || !password) {
      setError("Ingresa usuario y contraseña.");
      return;
    }
    setEntrando(true);
    try {
      const db = await getDb();
      const rows = await db.select<(Usuario & { password_hash: string })[]>(
        "SELECT id, nombre, usuario, rol, activo, password_hash FROM usuarios WHERE usuario = $1 AND activo = 1",
        [usuario.trim()]
      );
      const hash = await hashPassword(password);
      const fila = rows[0];
      if (!fila || fila.password_hash !== hash) {
        setError("Usuario o contraseña incorrectos.");
        setEntrando(false);
        return;
      }
      onLogin({ id: fila.id, nombre: fila.nombre, usuario: fila.usuario, rol: fila.rol, activo: fila.activo });
    } catch (err) {
      setError(`No se pudo iniciar sesión: ${String(err)}`);
      setEntrando(false);
    }
  }

  return (
    <div className="login-page login-dividido">
      {/* Izquierda: credenciales */}
      <div className="login-lado-form">
        <div className="login-form-caja">
          <p className="login-negocio">{config.nombre_negocio}</p>
          <h1 className="login-titulo">Iniciar sesión</h1>
          <p className="login-sub">Entra con tu usuario para abrir la caja.</p>
          <form onSubmit={entrar}>
            <div className="campo" style={{ marginBottom: 14 }}>
              <label>Usuario</label>
              <input value={usuario} onChange={(e) => setUsuario(e.target.value)} autoFocus />
            </div>
            <div className="campo" style={{ marginBottom: 14 }}>
              <label>Contraseña</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {error && <p className="error">{error}</p>}
            <button type="submit" className="cobrar-btn" disabled={entrando} style={{ marginTop: 6 }}>
              {entrando ? <><span className="spinner spinner-boton" aria-hidden="true" />Entrando…</> : "Entrar →"}
            </button>
          </form>
          <p className="login-pie">
            Kaxa{version ? ` · versión ${version}` : ""}
          </p>
          {notasVersion && (
            <details className="login-novedades-plegable">
              <summary>Novedades de esta versión</summary>
              <p style={{ whiteSpace: "pre-wrap", fontSize: 13, lineHeight: 1.5 }}>{notasVersion}</p>
            </details>
          )}
        </div>
      </div>

      {/* Derecha: Kax y cómo se ve el programa (capturas en tema claro) */}
      <div className="login-vitrina" aria-hidden="true">
        <div className="login-collage">
          <div className="login-ventana">
            <div className="login-ventana-barra">
              <span />
              <span />
              <span />
            </div>
            <img src={imgVenta} alt="" />
          </div>
          <img className="login-flotante login-flotante-reportes" src={imgReportes} alt="" />
          <img className="login-flotante login-flotante-estadisticas" src={imgEstadisticas} alt="" />
          <div className="login-kax">
            <div className="login-kax-burbuja">¡Hola! Soy Kax. Te aviso lo importante de tu negocio.</div>
            <KaxMascota pose="celebrando" size={150} />
          </div>
        </div>
        <div className="login-vitrina-texto">
          <h2>Kaxa</h2>
          <p>Ventas, inventario, cuentas y reportes de tu negocio en un solo lugar.</p>
          <ul>
            <li>🛒 Vende rápido, en bolívares o divisas</li>
            <li>📦 Inventario y compras al día</li>
            <li>📈 Reportes y estadísticas con Kax</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
