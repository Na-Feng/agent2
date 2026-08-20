'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Avatar, Button, Tooltip } from 'antd';
import {
  UserOutlined,
  ThunderboltOutlined,
  CopyOutlined,
  CheckOutlined,
  LikeOutlined,
  LikeFilled,
  DislikeOutlined,
  DislikeFilled,
  SyncOutlined,
} from '@ant-design/icons';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CitationList, type Citation } from './CitationCard';

export interface ChatMessageData {
  role: 'user' | 'assistant';
  content: string;
  citations?: Citation[];
  streaming?: boolean;
}

/** 代码块组件（黑白极简） */
function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      style={{
        margin: '12px 0',
        borderRadius: 6,
        overflow: 'hidden',
        border: '1px solid #27272a',
        background: '#09090b',
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '6px 12px',
          background: '#18181b',
          borderBottom: '1px solid #27272a',
          fontSize: 12,
          color: '#a1a1aa',
        }}
      >
        <span style={{ fontFamily: 'monospace', textTransform: 'uppercase' }}>
          {language || 'CODE'}
        </span>
        <button
          onClick={handleCopy}
          style={{
            background: 'transparent',
            border: 'none',
            color: copied ? '#ffffff' : '#a1a1aa',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            fontSize: 12,
            padding: '2px 6px',
            borderRadius: 4,
          }}
        >
          {copied ? <CheckOutlined /> : <CopyOutlined />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre style={{ margin: 0, padding: '12px 16px', overflowX: 'auto', color: '#f4f4f5', fontSize: 13, lineHeight: 1.6 }}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

/** 流式 Markdown 渲染 — ChatGPT 同款：空状态三点呼吸 + 有内容时细竖线闪烁 */
function StreamText({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          code({ className, children, ...props }) {
            const match = /language-(\w+)/.exec(className || '');
            const isBlock = Boolean(match) || String(children).includes('\n');
            if (isBlock) {
              return (
                <CodeBlock
                  language={match ? match[1] : ''}
                  code={String(children).replace(/\n$/, '')}
                />
              );
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
          table({ children }) {
            return (
              <div style={{ overflowX: 'auto', margin: '12px 0' }}>
                <table>{children}</table>
              </div>
            );
          },
          a({ href, children }) {
            return (
              <a href={href} target="_blank" rel="noreferrer" style={{ color: '#09090b', textDecoration: 'underline' }}>
                {children}
              </a>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
      {/* 流式光标：无内容时展示三点呼吸（等待首字），有内容时展示细竖线闪烁 */}
      {streaming && !text && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '6px 0' }} aria-label="正在生成">
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#09090b', animation: 'typingBounce 1.2s ease-in-out infinite' }} />
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#09090b', animation: 'typingBounce 1.2s ease-in-out 0.2s infinite' }} />
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#09090b', animation: 'typingBounce 1.2s ease-in-out 0.4s infinite' }} />
        </span>
      )}
      {streaming && !!text && (
        <span
          style={{
            display: 'inline-block',
            width: 2,
            height: '1.05em',
            marginLeft: 2,
            backgroundColor: '#09090b',
            verticalAlign: 'text-bottom',
            borderRadius: 1,
            animation: 'cursorBlink 1s step-end infinite',
          }}
        />
      )}
      <style>{`@keyframes cursorBlink{0%,50%{opacity:1}51%,100%{opacity:0}}@keyframes typingBounce{0%,80%,100%{transform:scale(0.7);opacity:0.5}40%{transform:scale(1);opacity:1}}`}</style>
    </div>
  );
}

/** 单条消息气泡（黑白极简） */
export function ChatMessage({
  message,
  onOpenCitation,
  onRegenerate,
}: {
  message: ChatMessageData;
  onOpenCitation?: (c: Citation) => void;
  onRegenerate?: () => void;
}) {
  const isUser = message.role === 'user';
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<'up' | 'down' | null>(null);

  const handleCopyContent = () => {
    navigator.clipboard.writeText(message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      style={{
        display: 'flex',
        gap: 12,
        marginBottom: 20,
        flexDirection: isUser ? 'row-reverse' : 'row',
        alignItems: 'flex-start',
      }}
    >
      {/* Avatar */}
      <Avatar
        size={32}
        icon={isUser ? <UserOutlined /> : <ThunderboltOutlined />}
        style={{
          backgroundColor: isUser ? '#27272a' : '#09090b',
          color: '#ffffff',
          border: '1px solid #3f3f46',
          flexShrink: 0,
        }}
      />

      {/* Bubble Container */}
      <div style={{ maxWidth: '82%', display: 'flex', flexDirection: 'column', alignItems: isUser ? 'flex-end' : 'flex-start' }}>
        {/* Author Label */}
        <div style={{ fontSize: 11, color: '#a1a1aa', marginBottom: 4, padding: '0 2px' }}>
          {isUser ? '您' : '企业助手'}
        </div>

        {/* Bubble Surface */}
        <div
          style={{
            background: isUser ? '#09090b' : '#ffffff',
            color: isUser ? '#ffffff' : '#09090b',
            padding: isUser ? '10px 16px' : '14px 18px',
            borderRadius: isUser ? '12px 2px 12px 12px' : '2px 12px 12px 12px',
            border: isUser ? '1px solid #18181b' : '1px solid #e4e4e7',
            fontSize: 14,
            lineHeight: 1.65,
            position: 'relative',
            width: '100%',
          }}
        >
          {isUser ? (
            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {message.content}
            </div>
          ) : (
            <>
              <StreamText text={message.content} streaming={message.streaming} />
              {message.citations && message.citations.length > 0 && (
                <CitationList citations={message.citations} onOpen={onOpenCitation} />
              )}
            </>
          )}
        </div>

        {/* Message Action Toolbar (Only for Assistant finished messages) */}
        {!isUser && !message.streaming && message.content && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              marginTop: 4,
              padding: '0 2px',
            }}
          >
            <Tooltip title={copied ? '已复制' : '复制回答'}>
              <Button
                type="text"
                size="small"
                icon={copied ? <CheckOutlined /> : <CopyOutlined />}
                onClick={handleCopyContent}
                style={{ color: '#71717a', fontSize: 12, height: 24, padding: '0 6px' }}
              >
                {copied ? '已复制' : '复制'}
              </Button>
            </Tooltip>

            <Tooltip title="有用">
              <Button
                type="text"
                size="small"
                icon={feedback === 'up' ? <LikeFilled style={{ color: '#09090b' }} /> : <LikeOutlined />}
                onClick={() => setFeedback(feedback === 'up' ? null : 'up')}
                style={{ color: feedback === 'up' ? '#09090b' : '#71717a', fontSize: 12, height: 24, padding: '0 6px' }}
              />
            </Tooltip>

            <Tooltip title="不准确">
              <Button
                type="text"
                size="small"
                icon={feedback === 'down' ? <DislikeFilled style={{ color: '#09090b' }} /> : <DislikeOutlined />}
                onClick={() => setFeedback(feedback === 'down' ? null : 'down')}
                style={{ color: feedback === 'down' ? '#09090b' : '#71717a', fontSize: 12, height: 24, padding: '0 6px' }}
              />
            </Tooltip>

            {onRegenerate && (
              <Tooltip title="重新生成">
                <Button
                  type="text"
                  size="small"
                  icon={<SyncOutlined />}
                  onClick={onRegenerate}
                  style={{ color: '#71717a', fontSize: 12, height: 24, padding: '0 6px' }}
                />
              </Tooltip>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** 消息流列表 */
export function MessageList({
  messages,
  onOpenCitation,
  onRegenerateLast,
}: {
  messages: ChatMessageData[];
  onOpenCitation?: (c: Citation) => void;
  onRegenerateLast?: () => void;
}) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: '20px 0' }}>
      {messages.map((m, i) => (
        <ChatMessage
          key={i}
          message={m}
          onOpenCitation={onOpenCitation}
          onRegenerate={i === messages.length - 1 && m.role === 'assistant' ? onRegenerateLast : undefined}
        />
      ))}
      <div ref={bottomRef} />
    </div>
  );
}
