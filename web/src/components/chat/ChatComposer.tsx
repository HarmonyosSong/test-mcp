import { SendHorizonal, Square } from 'lucide-react';
import { type ReactNode } from 'react';
import { MagneticButton } from '../MagneticButton';

interface ChatComposerProps {
  disabled: boolean;
  sending: boolean;
  value: string;
  onChange: (text: string) => void;
  /** 操作区左侧的附加内容（模型选择器、上下文用量等） */
  toolbarExtra?: ReactNode;
  onSend: (content: string) => void;
  onStop: () => void;
}

export function ChatComposer({
  disabled,
  sending,
  value,
  onChange,
  toolbarExtra,
  onSend,
  onStop,
}: ChatComposerProps) {

  const submit = () => {
    const content = value.trim();
    if (!content || disabled || sending) return;
    onSend(content);
  };

  return (
    <div className="chat-composer">
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
        placeholder={
          sending || disabled ? '请等待当前操作完成…' : '描述现象、发生时间和版本，或粘贴日志…'
        }
        disabled={disabled || sending}
        rows={2}
        aria-label="消息输入框"
      />
      <div className="chat-composer-actions">
        {toolbarExtra}
        <span className="chat-composer-spacer" />
        {sending ? (
          <MagneticButton
            type="button"
            className="chat-stop-button"
            onClick={onStop}
            title="停止当前回复"
          >
            <Square size={14} />
            <span>停止</span>
          </MagneticButton>
        ) : (
          <MagneticButton
            type="button"
            className="chat-send-button"
            onClick={submit}
            disabled={disabled || !value.trim()}
          >
            <SendHorizonal size={15} />
            <span>发送</span>
          </MagneticButton>
        )}
      </div>
    </div>
  );
}
