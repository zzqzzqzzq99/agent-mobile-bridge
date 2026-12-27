import React, { useMemo, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import {
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  Terminal,
  FileEdit,
  Sparkles,
  Wrench,
  AlertCircle,
  Loader2,
  Square
} from 'lucide-react';
import type { AgentId, ChatMessage, ToolEvent } from '../types';

marked.setOptions({ breaks: true, gfm: true });

function renderSafeMarkdown(text: string): string {
  const html = marked.parse(text) as string;
  return DOMPurify.sanitize(html);
}

const ToolCard: React.FC<{ tool: ToolEvent }> = ({ tool }) => {
  const [open, setOpen] = useState(tool.status === 'failed');
  const Icon = tool.name === 'command' ? Terminal : tool.name === 'file_change' ? FileEdit : Wrench;

  return (
    <div className={`tool-card status-${tool.status}`}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <span className="tool-head-left">
          <Icon size={13} />
          <span className="tool-title">{tool.title}</span>
        </span>
        <span className="tool-head-right">
          {tool.status === 'running' && <Loader2 size={12} className="spin" />}
          {tool.exitCode !== undefined && tool.exitCode !== null && (
            <span className="tool-exit">exit {tool.exitCode}</span>
          )}
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      {open && (tool.input || tool.output) && (
        <div className="tool-body">
          {tool.input && (
            <div>
              <div className="tool-sub-label">输入 / 变更</div>
              <pre>{tool.input}</pre>
            </div>
          )}
          {tool.output && (
            <div>
              <div className="tool-sub-label">输出</div>
              <pre>{tool.output}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface MessageItemProps {
  msg: ChatMessage;
  defaultThinkingOpen?: boolean;
  onHandoff: (fromMessageId: string, targetAgent: AgentId, instruction?: string) => void;
}

const MessageItem: React.FC<MessageItemProps> = ({ msg, defaultThinkingOpen = false, onHandoff }) => {
  const [thinkingOpen, setThinkingOpen] = useState(defaultThinkingOpen);
  const [copied, setCopied] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffNote, setHandoffNote] = useState('');

  const html = useMemo(() => (msg.content ? renderSafeMarkdown(msg.content) : ''), [msg.content]);

  if (msg.role === 'system') {
    return (
      <div className={`system-divider kind-${msg.kind}`}>
        <ArrowRightLeft size={13} />
        <span>{msg.content}</span>
      </div>
    );
  }

  if (msg.role === 'user') {
    return (
      <div className="msg-row msg-user">
        <div className="msg-bubble-user">
          {msg.meta?.collabMode ? (
            <span className="tag-collab">协作模式</span>
          ) : msg.agent ? (
            <span className={`tag-agent mini ${msg.agent}`}>
              @{msg.agent === 'codex' ? 'Codex' : 'Antigravity'}
            </span>
          ) : null}
          <div className="user-text">{msg.content}</div>
        </div>
      </div>
    );
  }

  const agent = msg.agent || 'codex';
  const otherAgent: AgentId = agent === 'codex' ? 'antigravity' : 'codex';
  const otherLabel = otherAgent === 'codex' ? 'Codex' : 'Antigravity';

  const copyContent = async () => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const triggerHandoff = (note?: string) => {
    onHandoff(msg.id, otherAgent, note);
    setHandoffOpen(false);
    setHandoffNote('');
  };

  return (
    <div className={`msg-row msg-assistant agent-${agent}`}>
      <div className="msg-agent-header">
        <span className={`agent-badge ${agent}`}>
          <Sparkles size={12} />
          {agent === 'codex' ? 'Codex' : 'Antigravity'}
        </span>
        {(msg.meta?.model || msg.meta?.effort) && (
          <span className="model-pill">
            {msg.meta.model || '默认模型'}
            {msg.meta.effort ? ` · ${msg.meta.effort}` : ''}
          </span>
        )}
        {msg.meta?.syncedCount && msg.meta.syncedCount > 0 ? (
          <span className="sync-pill">已同步 {msg.meta.syncedCount} 条</span>
        ) : null}
        {msg.status === 'streaming' && (
          <span className="streaming-pill">
            <Loader2 size={11} className="spin" /> 正在输出...
          </span>
        )}
        {msg.status === 'stopped' && (
          <span className="stopped-pill">
            <Square size={10} /> 已停止
          </span>
        )}
        {msg.meta?.durationMs !== undefined && msg.status !== 'streaming' && (
          <span className="duration-pill">{(msg.meta.durationMs / 1000).toFixed(1)}s</span>
        )}
      </div>

      {msg.thinking && (
        <div className="thinking-box">
          <button className="thinking-toggle" onClick={() => setThinkingOpen((v) => !v)}>
            {thinkingOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>思考过程 ({msg.thinking.length} 字)</span>
          </button>
          {thinkingOpen && <pre className="thinking-content">{msg.thinking}</pre>}
        </div>
      )}

      {msg.tools.length > 0 && (
        <div className="tools-list">
          {msg.tools.map((t) => (
            <ToolCard key={t.id} tool={t} />
          ))}
        </div>
      )}

      {msg.content ? (
        <div className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
      ) : msg.status === 'streaming' ? (
        <div className="thinking-placeholder">正在等待响应...</div>
      ) : null}

      {msg.status === 'error' && (
        <div className="msg-error-box">
          <AlertCircle size={14} />
          <span>{msg.meta?.error || '执行失败'}</span>
        </div>
      )}

      {msg.status !== 'streaming' && msg.content && (
        <div className="msg-actions">
          <button className="action-chip" onClick={copyContent}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? '已复制' : '复制'}
          </button>
          <button className="action-chip handoff-chip" onClick={() => setHandoffOpen((v) => !v)}>
            <ArrowRightLeft size={13} />
            转交 {otherLabel}
          </button>
        </div>
      )}

      {handoffOpen && (
        <div className="handoff-inline">
          <input
            type="text"
            placeholder={`可选：补充给 ${otherLabel} 的指令（留空直接继续推进）`}
            value={handoffNote}
            onChange={(e) => setHandoffNote(e.target.value)}
          />
          <div className="handoff-inline-btns">
            <button className="text-btn" onClick={() => triggerHandoff('请审查以上内容和当前 git diff，指出潜在问题。')}>
              审查
            </button>
            <button className="text-btn" onClick={() => triggerHandoff('请严格按照以上方案开始实现。')}>
              实现
            </button>
            <button className="btn-chip primary" onClick={() => triggerHandoff(handoffNote)}>
              立即转交
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

interface MessageListProps {
  messages: ChatMessage[];
  defaultThinkingOpen?: boolean;
  onHandoff: (fromMessageId: string, targetAgent: AgentId, instruction?: string) => void;
  onQuickPrompt: (prompt: string) => void;
}

export const MessageList: React.FC<MessageListProps> = ({
  messages,
  defaultThinkingOpen = false,
  onHandoff,
  onQuickPrompt
}) => {
  if (messages.length === 0) {
    return (
      <div className="empty-chat">
        <div className="empty-chat-badge">Codex × Antigravity</div>
        <h2>随时随地指挥双 Agent</h2>
        <p>底部可秒切单个模型，也可以启动一键协同流水线，或输入 <code>@codex</code> / <code>@agy</code> 快捷指定。</p>
        <div className="quick-prompts">
          <button onClick={() => onQuickPrompt('先总结当前项目的目录结构和核心模块，不要修改文件。')}>
            总结项目结构
          </button>
          <button onClick={() => onQuickPrompt('检查当前 git 状态和最近的改动，看看有没有潜在风险。')}>
            检查近期改动
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="message-list">
      {messages.map((m, idx) => (
        <MessageItem
          key={m.id}
          msg={m}
          defaultThinkingOpen={defaultThinkingOpen && (m.status === 'streaming' || idx >= messages.length - 2)}
          onHandoff={onHandoff}
        />
      ))}
    </div>
  );
};
