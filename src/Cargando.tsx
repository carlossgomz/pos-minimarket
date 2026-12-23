import { useEffect, useState } from "react";

// ---------------------------------------------------------------------
// Indicadores de carga. Todo en CSS (un borde que gira y una barrita que se
// desliza): sin imágenes ni librerías, y solo animan "transform", que es lo
// más barato para la tarjeta de video de una computadora vieja.
// ---------------------------------------------------------------------

// Cuántas consultas a la base hay en curso (ver db.ts).
let pendientes = 0;
const oyentes = new Set<(n: number) => void>();

export function seguirCarga<T>(promesa: Promise<T>): Promise<T> {
  pendientes++;
  oyentes.forEach((f) => f(pendientes));
  const terminar = () => {
    pendientes--;
    oyentes.forEach((f) => f(pendientes));
  };
  promesa.then(terminar, terminar);
  return promesa;
}

// Barra fina arriba de la ventana mientras se espera a la base de datos.
// Solo aparece si la espera pasa de 300 ms, para que las consultas rápidas
// no hagan parpadear nada.
export function BarraCarga() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let temporizador: number | undefined;
    const alCambiar = (n: number) => {
      if (n > 0) {
        if (temporizador === undefined) temporizador = window.setTimeout(() => setVisible(true), 300);
      } else {
        window.clearTimeout(temporizador);
        temporizador = undefined;
        setVisible(false);
      }
    };
    oyentes.add(alCambiar);
    return () => {
      oyentes.delete(alCambiar);
      window.clearTimeout(temporizador);
    };
  }, []);
  if (!visible) return null;
  return (
    <div className="barra-carga no-print" role="progressbar" aria-label="Cargando">
      <div />
    </div>
  );
}

// Círculo que gira + texto, para bloques que están cargando.
export function Cargando({ texto = "Cargando…", pantalla = false }: { texto?: string; pantalla?: boolean }) {
  return (
    <div className={pantalla ? "cargando cargando-pantalla" : "cargando"} role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{texto}</span>
    </div>
  );
}
