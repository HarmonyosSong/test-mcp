import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import type { Investigation } from '../../types';

type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[]; url?: string };
type Evidence = Investigation['evidence'];

/** Transform only plain Markdown text. Code blocks, inline code and existing links are left intact. */
function linkCitations(evidence: Evidence) {
  const indices = new Map(evidence.map((item, index) => [item.id, index + 1]));
  function transform(parent: MarkdownNode) {
    if (!parent.children || ['link', 'linkReference'].includes(parent.type)) return;
    parent.children = parent.children.flatMap(child => {
      if (child.type !== 'text' || !child.value) {
        transform(child);
        return [child];
      }
      return child.value.split(/(\bev-[a-f0-9]{16}\b)/g).filter(Boolean).map(value => {
        const index = indices.get(value);
        return index
          ? { type: 'link', url: '#evidence-' + value, children: [{ type: 'text', value: '[' + index + ']' }] }
          : { type: 'text', value };
      });
    });
  }
  return () => transform;
}

export function MarkdownContent({ content, evidence, onEvidence }: {
  content: string;
  evidence?: Evidence;
  onEvidence?: (id: string) => void;
}) {
  const components: Components = {
    a: ({ href, children, node: _node, ...props }) => {
      const id = href?.match(/^#evidence-(ev-[a-f0-9]{16})$/)?.[1];
      const entry = id && evidence?.find(item => item.id === id);
      if (entry && onEvidence) {
        return <button type="button" className="evidence-ref" title={entry.location || entry.id}
          aria-label={'查看依据 ' + (entry.location || entry.id)} onClick={() => onEvidence(entry.id)}>{children}</button>;
      }
      return <a href={href} target="_blank" rel="noopener noreferrer" {...props}>{children}</a>;
    },
  };
  return (
    <div className="chat-markdown">
      <ReactMarkdown remarkPlugins={evidence?.length ? [remarkGfm, linkCitations(evidence)] : [remarkGfm]}
        rehypePlugins={[rehypeHighlight]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
