import { SendHorizonal, Square } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { MagneticButton } from '../MagneticButton';

interface ChatComposerProps {
  disabled: boolean;
  sending: boolean;
  /** 操作区左侧的附加内容（模型选择器、上下文用量等） */
  toolbarExtra?: ReactNode;
  onSend: (content: string) => void;
  onStop: () => void;
}

export function ChatComposer({
  disabled,
  sending,
  toolbarExtra,
  onSend,
  onStop,
}: ChatComposerProps) {
  const [value, setValue] = useState('');

  const submit = () => {
    const content = value.trim();
    if (!content || disabled || sending) return;
    onSend(content);
    setValue('');
  };

  return (
    <div className="chat-composer">
      <textarea
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
        placeholder={
          disabled ? '配置模型后即可开始对话' : '描述你遇到的 App 问题（鸿蒙/Android/iOS），可粘贴日志或代码…'
        }
        disabled={disabled || sending}
        rows={3}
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
