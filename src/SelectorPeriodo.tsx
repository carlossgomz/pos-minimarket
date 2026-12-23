import { useEffect, useRef, useState } from "react";

// Filtro de período en un solo botón desplegable (Reportes y Estadísticas):
// los atajos (Hoy, Este mes…) arriba y un rango personalizado abajo.
export type AtajoPeriodo = { clave: string; etiqueta: string };

// "2026-12-01" → "01/12/2026"
function fechaCorta(iso: string) {
  const [a, m, d] = iso.split("-");
  return a && m && d ? `${d}/${m}/${a}` : iso;
}

export function SelectorPeriodo({
  desde,
  hasta,
  atajos,
  seleccionado,
  onAtajo,
  onRango,
}: {
  desde: string;
  hasta: string;
  atajos: AtajoPeriodo[];
  // clave del atajo activo, o "personalizado"
  seleccionado: string;
  onAtajo: (clave: string) => void;
  onRango: (desde: string, hasta: string) => void;
}) {
  const [abierto, setAbierto] = useState(false);
  const [desdeTmp, setDesdeTmp] = useState(desde);
  const [hastaTmp, setHastaTmp] = useState(hasta);
  const ref = useRef<HTMLDivElement>(null);

  // Al abrir, el rango personalizado arranca con el período actual.
  useEffect(() => {
    if (abierto) {
      setDesdeTmp(desde);
      setHastaTmp(hasta);
    }
  }, [abierto, desde, hasta]);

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

  const atajo = atajos.find((a) => a.clave === seleccionado);
  const rangoTexto = desde === hasta ? fechaCorta(desde) : `${fechaCorta(desde)} – ${fechaCorta(hasta)}`;
  const rangoValido = !!desdeTmp && !!hastaTmp && desdeTmp <= hastaTmp;

  return (
    <div ref={ref} className="periodo no-print">
      <button
        type="button"
        className={`periodo-boton${abierto ? " periodo-boton-abierto" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={abierto}
        onClick={() => setAbierto((v) => !v)}
      >
        <span aria-hidden="true">📅</span>
        <span className="periodo-nombre">{atajo ? atajo.etiqueta : "Personalizado"}</span>
        <span className="periodo-rango">{rangoTexto}</span>
        <span aria-hidden="true" className="menu-opciones-flecha">▾</span>
      </button>
      {abierto && (
        <div className="periodo-panel" role="dialog" aria-label="Elegir período">
          <div className="periodo-atajos">
            {atajos.map((a) => (
              <button
                key={a.clave}
                type="button"
                className={`periodo-atajo${a.clave === seleccionado ? " periodo-atajo-activo" : ""}`}
                onClick={() => {
                  onAtajo(a.clave);
                  setAbierto(false);
                }}
              >
                {a.etiqueta}
                {a.clave === seleccionado && <span aria-hidden="true">✓</span>}
              </button>
            ))}
          </div>
          <div className="periodo-personalizado">
            <p className="periodo-titulo">Rango personalizado</p>
            <div className="periodo-fechas">
              <label>
                Desde
                <input type="date" value={desdeTmp} max={hastaTmp || undefined} onChange={(e) => setDesdeTmp(e.target.value)} />
              </label>
              <label>
                Hasta
                <input type="date" value={hastaTmp} min={desdeTmp || undefined} onChange={(e) => setHastaTmp(e.target.value)} />
              </label>
            </div>
            {!rangoValido && desdeTmp && hastaTmp && (
              <p className="periodo-error">La fecha de inicio no puede ser después de la de fin.</p>
            )}
            <button
              type="button"
              className="periodo-aplicar"
              disabled={!rangoValido}
              onClick={() => {
                onRango(desdeTmp, hastaTmp);
                setAbierto(false);
              }}
            >
              Aplicar rango
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
