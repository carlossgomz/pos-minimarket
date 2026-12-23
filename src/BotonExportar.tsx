import { useEffect, useRef, useState } from "react";
import { FormatoExport } from "./exportarExcel";

// Botón "⬇ Exportar ▾" con los formatos disponibles. Íconos en SVG en línea
// (sin imágenes ni librerías): pesan casi nada.
function IconoArchivo({ color, texto }: { color: string; texto: string }) {
  return (
    <svg width="22" height="26" viewBox="0 0 22 26" aria-hidden="true" className="exportar-icono">
      <path d="M3 1h11l7 7v15a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2z" fill="#fff" stroke={color} strokeWidth="1.5" />
      <path d="M14 1v7h7" fill="none" stroke={color} strokeWidth="1.5" />
      <rect x="0" y="12" width="17" height="9" rx="2" fill={color} />
      <text x="8.5" y="19" textAnchor="middle" fontSize="6.5" fontWeight="700" fill="#fff" fontFamily="Arial, sans-serif">
        {texto}
      </text>
    </svg>
  );
}

const FORMATOS: { formato: FormatoExport; etiqueta: string; detalle: string; color: string; texto: string }[] = [
  { formato: "excel", etiqueta: "Excel", detalle: "Para editar y sacar cuentas", color: "#1d6f42", texto: "XLS" },
  { formato: "pdf", etiqueta: "PDF", detalle: "Para imprimir o enviar", color: "#d93025", texto: "PDF" },
  { formato: "csv", etiqueta: "CSV", detalle: "Para otros programas o el contador", color: "#6b7280", texto: "CSV" },
];

export function BotonExportar({
  onExportar,
  disabled,
}: {
  onExportar: (formato: FormatoExport) => void | Promise<unknown>;
  disabled?: boolean;
}) {
  const [abierto, setAbierto] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!abierto) return;
    function alHacerClicFuera(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setAbierto(false);
    }
    function alPresionarTecla(e: KeyboardEvent) {
      if (e.key === "Escape") setAbierto(false);
    }
    document.addEventListener("mousedown", alHacerClicFuera);
    document.addEventListener("keydown", alPresionarTecla);
    return () => {
      document.removeEventListener("mousedown", alHacerClicFuera);
      document.removeEventListener("keydown", alPresionarTecla);
    };
  }, [abierto]);

  return (
    <div ref={ref} className="menu-opciones no-print">
      <button
        type="button"
        className={`menu-opciones-boton exportar-boton${abierto ? " menu-opciones-boton-abierto" : ""}`}
        aria-haspopup="menu"
        aria-expanded={abierto}
        disabled={disabled}
        title={disabled ? "No hay datos para exportar" : "Exportar a Excel, PDF o CSV"}
        onClick={() => setAbierto((v) => !v)}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 1.5v8.5M4.5 6.8 8 10.3l3.5-3.5M2 12.5v1A1.5 1.5 0 0 0 3.5 15h9a1.5 1.5 0 0 0 1.5-1.5v-1" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        Exportar <span aria-hidden="true" className="menu-opciones-flecha">▾</span>
      </button>
      {abierto && (
        <div className="menu-opciones-lista exportar-lista" role="menu">
          {FORMATOS.map((f) => (
            <button
              key={f.formato}
              type="button"
              role="menuitem"
              className="menu-item exportar-item"
              onClick={() => {
                setAbierto(false);
                void onExportar(f.formato);
              }}
            >
              <IconoArchivo color={f.color} texto={f.texto} />
              <span>
                <strong>{f.etiqueta}</strong>
                <small>{f.detalle}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
