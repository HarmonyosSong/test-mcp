import { useState } from 'react';
import { Search, FolderGit2, MessageSquare, Plus, Trash2 } from 'lucide-react';
import { formatDate } from '../../format';
import { MagneticButton } from '../MagneticButton';
import type { ChatConversationSummary } from '../../types';
import './chat-card.css';

interface ChatPanelProps {
  summaries: ChatConversationSummary[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onDelete: (id: string) => void;
}

export function ChatPanel({ summaries, activeId, onSelect, onCreate, onDelete }: ChatPanelProps) {
  const [query, setQuery] = useState('');
  const visible = summaries.filter(item =>
    [item.title, item.id, item.repository_name].some(text => text?.toLowerCase().includes(query.trim().toLowerCase())),
  );
  return (
    <div className="queue-pane" aria-label="聊天会话列表">
      <div className="queue-controls">
        <MagneticButton className="new-chat-button" type="button" onClick={onCreate}>
          <Plus size={15} />
          <span>新建会话</span>
        </MagneticButton>
        <label className="search-field">
          <Search size={14} />
          <input value={query} onChange={event => setQuery(event.target.value)} type="search" placeholder="搜索会话、仓库或 ID" aria-label="搜索会话" />
        </label>
      </div>

      <div className="queue-list scroll-region">
        {visible.length ? (
          visible.map((item) => (
            <div
              key={item.id}
              className={`case-card chat-card ${activeId === item.id ? 'selected' : ''}`}
            >
              <button
                type="button"
                className="chat-card-main"
                onClick={() => onSelect(item.id)}
                aria-current={activeId === item.id ? 'true' : undefined}
              >
                <span className="case-card-topline">
                  <span className="chat-card-title">
                    <MessageSquare size={13} aria-hidden="true" />
                    <strong title={item.title}>{item.title}</strong>
                  </span>
                  {item.channel === 'yach_im' && <span className="chat-channel-badge">知音楼</span>}
                  {item.eval_bug_id ? <span className="chat-channel-badge chat-eval-badge">评测</span> : null}
                </span>
                <span className="case-card-meta">
                  <span className="case-date">{formatDate(item.updated_at)}</span>
                  <span className="chat-card-count">{item.message_count} 条消息</span>
                </span>
                {item.repository_name && (
                  <span className="chat-card-repository" title={item.repository_name}>
                    <FolderGit2 size={12} aria-hidden="true" />
                    <span>{item.repository_name}</span>
                  </span>
                )}
              </button>
              <button
                type="button"
                className="chat-card-delete"
                onClick={() => onDelete(item.id)}
                aria-label={`删除会话 ${item.title}`}
                title="删除会话"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))
        ) : (
          <div className="empty-queue">
            <MessageSquare size={26} />
            <strong>{query ? '没有匹配的会话' : '还没有会话'}</strong>
            <span>{query ? '请尝试其他关键词' : '点击「新建会话」开始提问'}</span>
          </div>
        )}
      </div>
    </div>
  );
}
