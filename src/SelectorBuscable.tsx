import { useEffect, useMemo, useRef, useState } from "react";

// Selector con barra de búsqueda — reemplaza a un <select> cuando la lista
// es larga (ej. proveedores): se escribe parte del nombre o del RIF y se
// filtra al instante. Filtra en memoria sobre la lista que ya está cargada,
// sin consultas extra a la base, y muestra como máximo MAX_VISIBLES filas
// para que no pese en computadoras viejas aunque haya cientos.
// Teclado: ↑/↓ para moverse, Enter para elegir, Escape para cerrar.
export type OpcionSelector = { valor: string; etiqueta: string; detalle?: string };

const MAX_VISIBLES = 50;

function normalizar(s: string) {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export function SelectorBuscable({
  opciones,
  valor,
  onCambiar,
  placeholder = "Buscar…",
}: {
  opciones: OpcionSelector[];
  valor: string;
  onCambiar: (valor: string) => void;
  placeholder?: string;
}) {
  const [texto, setTexto] = useState("");
  const [abierto, setAbierto] = useState(false);
  const [resaltado, setResaltado] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const listaRef = useRef<HTMLDivElement>(null);

  const seleccionada = opciones.find((o) => o.valor === valor) ?? null;

  const filtradas = useMemo(() => {
    const q = normalizar(texto.trim());
    const lista = q
      ? opciones.filter((o) => normalizar(`${o.etiqueta} ${o.detalle ?? ""}`).includes(q))
      : opciones;
    return lista.slice(0, MAX_VISIBLES);
  }, [opciones, texto]);

  useEffect(() => {
    if (!abierto) return;
    function alHacerClicFuera(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) cerrar();
    }
    document.addEventListener("mousedown", alHacerClicFuera);
    return () => document.removeEventListener("mousedown", alHacerClicFuera);
  }, [abierto]);

  // Mantiene visible la fila resaltada al moverse con el teclado.
  useEffect(() => {
    const fila = listaRef.current?.children[resaltado] as HTMLElement | undefined;
    fila?.scrollIntoView({ block: "nearest" });
  }, [resaltado]);

  function cerrar() {
    setAbierto(false);
    setTexto("");
  }

  function elegir(o: OpcionSelector) {
    onCambiar(o.valor);
    cerrar();
  }

  function alPresionarTecla(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setAbierto(true);
      setResaltado((i) => Math.min(i + 1, filtradas.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setResaltado((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      // Siempre se frena: si no, Enter enviaría el formulario de la factura.
      e.preventDefault();
      if (abierto && filtradas[resaltado]) elegir(filtradas[resaltado]);
    } else if (e.key === "Escape") {
      cerrar();
    }
  }

  return (
    <div ref={ref} className="selector-buscable">
      <input
        type="text"
        value={abierto ? texto : seleccionada ? `${seleccionada.etiqueta}${seleccionada.detalle ? ` — ${seleccionada.detalle}` : ""}` : ""}
        placeholder={seleccionada ? `${seleccionada.etiqueta}` : placeholder}
        onFocus={() => {
          setAbierto(true);
          setResaltado(0);
        }}
        onChange={(e) => {
          setTexto(e.target.value);
          setAbierto(true);
          setResaltado(0);
        }}
        onKeyDown={alPresionarTecla}
        role="combobox"
        aria-expanded={abierto}
        autoComplete="off"
      />
      {abierto && (
        <div ref={listaRef} className="selector-buscable-lista" role="listbox">
          {filtradas.length === 0 ? (
            <div className="selector-buscable-vacio">Sin resultados para “{texto}”</div>
          ) : (
            filtradas.map((o, i) => (
              <button
                key={o.valor}
                type="button"
                role="option"
                aria-selected={o.valor === valor}
                className={`selector-buscable-opcion${i === resaltado ? " selector-buscable-resaltada" : ""}${o.valor === valor ? " selector-buscable-elegida" : ""}`}
                onMouseEnter={() => setResaltado(i)}
                // mousedown en vez de click: así se elige antes de que el
                // input pierda el foco.
                onMouseDown={(e) => {
                  e.preventDefault();
                  elegir(o);
                }}
              >
                <span>{o.etiqueta}</span>
                {o.detalle && <span className="selector-buscable-detalle">{o.detalle}</span>}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
