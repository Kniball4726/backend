/**
 * Utilidades de formateo de fechas en huso horario argentino (-03:00)
 * y procesamiento/escape XML para los servicios SOAP de AFIP / ARCA.
 */

export function formatArgentinaIso(date: Date): string {
  const ar = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return ar.toISOString().replace(/\.\d{3}Z$/, '-03:00');
}

export function formatArgentinaDateYmd(date: Date): string {
  const ar = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return ar.toISOString().slice(0, 10).replace(/-/g, '');
}

export function escapeXml(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function unescapeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function extractSoapFault(xml: string): string | null {
  const match = xml.match(/<faultstring>([\s\S]*?)<\/faultstring>/i);
  if (!match) {
    return null;
  }
  return unescapeXmlEntities(match[1].trim());
}

export function extractAfipTagMessages(
  xml: string,
  itemTag: 'Err' | 'Obs',
): string[] {
  const regex = new RegExp(`<${itemTag}>([\\s\\S]*?)<\\/${itemTag}>`, 'gi');
  const messages: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const block = match[1];
    const code = block.match(/<Code>([\s\S]*?)<\/Code>/i)?.[1]?.trim();
    const msg = block.match(/<Msg>([\s\S]*?)<\/Msg>/i)?.[1]?.trim();
    if (code || msg) {
      messages.push(code ? `[${code}] ${msg || ''}`.trim() : msg!);
    }
  }
  return messages;
}
