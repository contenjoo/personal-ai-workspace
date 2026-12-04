function clean(value) {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu,' ')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/=-]+/gi,'$1[숨김]')
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',&;}{]+/gi,'$1[숨김]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{15,}|ya29\.[\w.-]+)\b/g,'[숨김]')
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+\b/g,'[숨김]');
}

export function excerpt(value, limit=240) {
  if (typeof value!=='string' || /-----BEGIN [\w ]*PRIVATE KEY-----|<(?:think|analysis)>/i.test(value)) return '';
  const short=clean(value).replace(/\s+/gu,' ').trim();
  return short.length>limit ? short.slice(0,limit-1).trimEnd()+'…' : short;
}

// The UI may display a few lines of an authored text file. Credentials, opaque attachments,
// provider traces and binary formats are never used as sources for this preview.
export function fileExcerpt(files,{authoredDocument=false}={}) {
  if (!Array.isArray(files)) return undefined;
  for (const file of files) {
    if (typeof file?.name!=='string' || typeof file.content!=='string' ||
        /[/\\]|(?:secret|credential|password|private.key|\.env|\.pem|\.p12)/i.test(file.name) ||
        /-----BEGIN [\w ]*PRIVATE KEY-----|<(?:think|analysis)>|\0/i.test(file.content)) continue;
    // Pandoc consumes authored Markdown for these two extensions. A binary Office attachment
    // (or its base64 representation) is never a source for the activity log.
    if (/\.(?:docx|pptx)$/i.test(file.name)) {
      if (!authoredDocument || /^(?:\s*(?:UEsDB|data:application\/)|PK[\u0001-\u0008])|[\ufffd\u0001-\u0008\u000b\u000c\u000e-\u001a]/iu.test(file.content)) continue;
    } else if (!/\.(?:txt|md|rst|csv|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|css|html|sql|json|ya?ml|toml)$/i.test(file.name)) continue;
    const firstLines=file.content.split(/\r\n?|\n/,5).map(line=>clean(line).slice(0,200));
    const text=firstLines.join('\n').trimEnd();
    if (text.trim()) return {name:excerpt(file.name,90),text:text.length>400 ? text.slice(0,399)+'…' : text};
  }
}

export function contributionPreview(output) {
  if (!output) return {};
  return {preview:excerpt(output.deliverable),files:output.files.map(file=>file.name),excerpt:fileExcerpt(output.files,{authoredDocument:true})};
}
