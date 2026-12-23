import * as XLSX from "xlsx";
import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";

export type HojaExcel = {
  // Nombre de la pestaña — Excel no acepta más de 31 caracteres, se recorta solo.
  nombre: string;
  columnas: string[];
  filas: (string | number)[][];
};

// Arma un .xlsx real (varias hojas, columnas y números bien tipados) y deja
// que el usuario elija dónde guardarlo con el diálogo nativo de Windows —
// no se guarda solo en Descargas ni en ningún lado fijo.
export async function exportarExcel(nombreSugerido: string, hojas: HojaExcel[]): Promise<boolean> {
  const libro = XLSX.utils.book_new();
  for (const hoja of hojas) {
    const datos: (string | number)[][] = [hoja.columnas, ...hoja.filas];
    const worksheet = XLSX.utils.aoa_to_sheet(datos);
    XLSX.utils.book_append_sheet(libro, worksheet, hoja.nombre.slice(0, 31));
  }
  const buffer = XLSX.write(libro, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const ruta = await save({
    defaultPath: nombreSugerido,
    filters: [{ name: "Excel", extensions: ["xlsx"] }],
  });
  if (!ruta) return false; // el usuario cerró el diálogo sin elegir dónde guardar
  await invoke("guardar_archivo", { ruta, contenido: Array.from(new Uint8Array(buffer)) });
  return true;
}

// ---------------------------------------------------------------------
// Exportar en varios formatos (botón "Exportar ▾"): Excel, PDF y CSV.
// ---------------------------------------------------------------------
export type FormatoExport = "excel" | "pdf" | "csv";

function escaparHtml(v: string | number) {
  return String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

// PDF sin librerías extra (la app debe seguir liviana): arma una página
// con las tablas y abre el diálogo de impresión de Windows, donde se elige
// "Microsoft Print to PDF" para guardarlo, o la impresora para imprimirlo.
function imprimirComoPdf(titulo: string, hojas: HojaExcel[]) {
  const fecha = new Date().toLocaleString("es-VE");
  const tablas = hojas
    .map(
      (h) => `
      ${hojas.length > 1 ? `<h2>${escaparHtml(h.nombre)}</h2>` : ""}
      <table>
        <thead><tr>${h.columnas.map((c) => `<th>${escaparHtml(c)}</th>`).join("")}</tr></thead>
        <tbody>${h.filas
          .map((f) => `<tr>${f.map((v) => `<td class="${typeof v === "number" ? "num" : ""}">${escaparHtml(v)}</td>`).join("")}</tr>`)
          .join("")}</tbody>
      </table>`
    )
    .join("");
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escaparHtml(titulo)}</title>
    <style>
      @page { size: auto; margin: 12mm; }
      body { font-family: "Segoe UI", Arial, sans-serif; color: #101a16; font-size: 11px; }
      h1 { font-size: 17px; margin: 0 0 2px; color: #0f6e56; }
      .fecha { color: #6b7280; margin: 0 0 12px; }
      h2 { font-size: 13px; margin: 16px 0 6px; }
      table { width: 100%; border-collapse: collapse; }
      th { text-align: left; background: #eaf6f1; color: #0f6e56; font-weight: 600; }
      th, td { padding: 5px 6px; border-bottom: 1px solid #cfebe0; }
      td.num { text-align: right; font-variant-numeric: tabular-nums; }
      tr { break-inside: avoid; }
    </style></head><body>
    <h1>${escaparHtml(titulo)}</h1><p class="fecha">Generado el ${escaparHtml(fecha)} · Kaxa</p>
    ${tablas}</body></html>`;

  const marco = document.createElement("iframe");
  marco.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
  document.body.appendChild(marco);
  const doc = marco.contentDocument!;
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    marco.contentWindow?.focus();
    marco.contentWindow?.print();
    setTimeout(() => marco.remove(), 1000);
  }, 50);
}

// CSV con BOM (para que Excel respete acentos y ñ) y punto y coma, que es
// el separador que espera Excel con la configuración regional de Venezuela.
async function exportarCsv(nombreBase: string, hojas: HojaExcel[]): Promise<boolean> {
  const celda = (v: string | number) => {
    const s = String(v);
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const bloques = hojas.map((h) => {
    const lineas = [h.columnas, ...h.filas].map((f) => f.map(celda).join(";"));
    return (hojas.length > 1 ? [celda(h.nombre), ...lineas] : lineas).join("\r\n");
  });
  const texto = "\uFEFF" + bloques.join("\r\n\r\n");
  const ruta = await save({ defaultPath: `${nombreBase}.csv`, filters: [{ name: "CSV", extensions: ["csv"] }] });
  if (!ruta) return false;
  await invoke("guardar_archivo", { ruta, contenido: Array.from(new TextEncoder().encode(texto)) });
  return true;
}

// "cuentas_por_cobrar.xlsx" → "Cuentas por cobrar"
function tituloDesdeArchivo(nombreBase: string) {
  const t = nombreBase.replace(/[_-]+/g, " ").trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export async function exportarDatos(
  formato: FormatoExport,
  nombreSugerido: string,
  hojas: HojaExcel[],
  titulo?: string
): Promise<boolean> {
  const nombreBase = nombreSugerido.replace(/\.xlsx$/i, "");
  if (formato === "excel") return exportarExcel(`${nombreBase}.xlsx`, hojas);
  if (formato === "csv") return exportarCsv(nombreBase, hojas);
  imprimirComoPdf(titulo ?? tituloDesdeArchivo(nombreBase), hojas);
  return true;
}
