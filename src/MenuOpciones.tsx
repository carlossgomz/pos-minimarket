import { useEffect, useRef, useState } from "react";

// Botón "Opciones ▾" que despliega acciones secundarias (imprimir, exportar,
// importar...) para que no queden todas sueltas encima de la tabla.
// Se cierra al elegir una opción, al hacer clic afuera o con Escape.
// Va con position:absolute dentro de su propio contenedor relativo: ningún
// ancestro de Inventario tiene transform (ver .seccion-ancha en styles.css),
// así que no hace falta un portal como en el menú "⋮" de cada fila.
export type OpcionMenu = {
  etiqueta: string;
  onClick: () => void;
  disabled?: boolean;
  titulo?: string;
};

export function MenuOpciones({ opciones, etiqueta = "Opciones" }: { opciones: OpcionMenu[]; etiqueta?: string }) {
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
        className={`menu-opciones-boton${abierto ? " menu-opciones-boton-abierto" : ""}`}
        aria-haspopup="menu"
        aria-expanded={abierto}
        onClick={() => setAbierto((v) => !v)}
      >
        {etiqueta} <span aria-hidden="true" className="menu-opciones-flecha">▾</span>
      </button>
      {abierto && (
        <div className="menu-opciones-lista" role="menu">
          {opciones.map((o) => (
            <button
              key={o.etiqueta}
              type="button"
              role="menuitem"
              className="menu-item"
              disabled={o.disabled}
              title={o.titulo}
              onClick={() => {
                setAbierto(false);
                o.onClick();
              }}
            >
              {o.etiqueta}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Interruptor de encendido/apagado (en vez de un botón con texto que cambia).
export function Interruptor({
  activo,
  onCambiar,
  etiqueta,
}: {
  activo: boolean;
  onCambiar: (v: boolean) => void;
  etiqueta: string;
}) {
  return (
    <label className="interruptor no-print">
      <input type="checkbox" role="switch" checked={activo} onChange={(e) => onCambiar(e.target.checked)} />
      <span className="interruptor-pista" aria-hidden="true">
        <span className="interruptor-bolita" />
      </span>
      <span>{etiqueta}</span>
    </label>
  );
}
