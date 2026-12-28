import hljs from 'highlight.js/lib/common';
import { useMemo, type CSSProperties } from 'react';
import type { CodeLine } from './toolResultParsing';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function NumberedCodeView({
  lines,
  highlightLine,
  maxHeight,
  language,
}: {
  lines: CodeLine[];
  highlightLine?: number | null;
  maxHeight?: CSSProperties['maxHeight'];
  language?: string;
}) {
  const rendered = useMemo(() => {
    const lang = language && language !== 'plaintext' && hljs.getLanguage(language) ? language : null;
    return lines.map((line) => {
      if (!lang) return escapeHtml(line.text);
      try {
        return hljs.highlight(line.text, { language: lang, ignoreIllegals: true }).value || ' ';
      } catch {
        return escapeHtml(line.text);
      }
    });
  }, [lines, language]);

  return (
    <div className="cv-scroll" style={maxHeight !== undefined ? { maxHeight } : undefined}>
      <table className="cv-table">
        <tbody>
          {lines.map((line, index) => (
            <tr
              key={line.lineNo}
              className={highlightLine != null && line.lineNo === highlightLine ? 'cv-row-highlight' : undefined}
            >
              <td className="cv-gutter">{line.lineNo}</td>
              <td className="cv-code"><code dangerouslySetInnerHTML={{ __html: rendered[index] || ' ' }} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
