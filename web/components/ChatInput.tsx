'use client';

import React, { useState, useRef, useEffect } from 'react';
import { Tooltip, Popover, Progress } from 'antd';
import {
  ArrowUpOutlined,
  StopFilled,
  ThunderboltOutlined,
  CompassOutlined,
  CloseCircleFilled,
} from '@ant-design/icons';

export interface ContextUsageInfo {
  usedTokens: number;
  contextWindow: number;
  status: 'ok' | 'compress' | 'reject';
  /** 最近一次压缩移除的消息数（发生过压缩才有） */
  removedCount?: number;
}

interface ChatInputProps {
  value: string;
  onChange: (val: string) => void;
  onSend: (text?: string) => void;
  onStop: () => void;
  loading: boolean;
  mode: 'fast' | 'deep';
  onModeChange: (mode: 'fast' | 'deep') => void;
  disabled?: boolean;
  /** 上下文窗口用量（null 时不显示） */
  ctxUsage?: ContextUsageInfo | null;
}

/** 环形上下文用量指示器：嵌入输入框工具栏，悬停浮窗显示明细 */
function ContextRing({ usage }: { usage: ContextUsageInfo }) {
  const percent = Math.min(100, Math.round((usage.usedTokens / Math.max(1, usage.contextWindow)) * 100));
  const color = usage.status === 'ok' ? '#52c41a' : usage.status === 'compress' ? '#faad14' : '#ff4d4f';
  const statusText =
    usage.status === 'ok'
      ? '状态正常，可直接继续对话'
      : usage.status === 'compress'
        ? '已接近上限，早期对话已自动压缩为摘要'
        : '接近上限，建议新建会话';
  return (
    <Popover
      trigger="hover"
      placement="topRight"
      styles={{ content: { width: 250, padding: '10px 12px' } }}
      content={
        <div style={{ fontSize: 12, color: '#18181b' }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>上下文窗口占用</div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
            <span style={{ color: '#71717a' }}>已用 / 总量</span>
            <span style={{ fontVariantNumeric: 'tabular-nums' }}>
              {usage.usedTokens.toLocaleString()} / {usage.contextWindow.toLocaleString()} tokens
            </span>
          </div>
          <Progress
            percent={percent}
            size="small"
            strokeColor={color}
            style={{ margin: '0 0 6px' }}
          />
          <div style={{ color: '#71717a', marginBottom: 2 }}>状态：{statusText}</div>
          {usage.removedCount ? (
            <div style={{ color: '#71717a' }}>最近一次压缩移除了 {usage.removedCount} 条早期消息</div>
          ) : null}
          <div style={{ color: '#a1a1aa', marginTop: 6, fontSize: 11 }}>
            超过 80% 自动压缩早期对话；超过 95% 拒绝并建议新开会话
          </div>
        </div>
      }
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ display: 'flex', alignItems: 'center', padding: '0 2px', cursor: 'default' }}
      >
        <Progress
          type="circle"
          percent={percent}
          size={26}
          strokeWidth={11}
          strokeColor={color}
          trailColor="#f4f4f5"
          format={() => null}
        />
      </div>
    </Popover>
  );
}

export function ChatInput({
  value,
  onChange,
  onSend,
  onStop,
  loading,
  mode,
  onModeChange,
  disabled,
  ctxUsage,
}: ChatInputProps) {
  const [isFocused, setIsFocused] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // 自动调整高度
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      const scrollHeight = textareaRef.current.scrollHeight;
      textareaRef.current.style.height = `${Math.min(Math.max(scrollHeight, 44), 180)}px`;
    }
  }, [value]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!loading && value.trim() && !disabled) {
        onSend();
      }
    }
  };

  const hasContent = value.trim().length > 0;

  return (
    <div style={{ maxWidth: 840, margin: '0 auto', width: '100%' }}>
      {/* Main Input Capsule Card */}
      <div
        style={{
          background: '#ffffff',
          border: isFocused ? '1px solid #09090b' : '1px solid #e4e4e7',
          borderRadius: 16,
          boxShadow: isFocused
            ? '0 0 0 1px #09090b, 0 12px 28px -6px rgba(0, 0, 0, 0.08)'
            : '0 4px 20px -2px rgba(0, 0, 0, 0.04), 0 2px 6px -1px rgba(0, 0, 0, 0.02)',
          padding: '12px 16px 10px',
          display: 'flex',
          flexDirection: 'column',
          transition: 'all 0.2s cubic-bezier(0.16, 1, 0.3, 1)',
          cursor: 'text',
        }}
        onClick={() => textareaRef.current?.focus()}
      >
        {/* Text Input Area */}
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onKeyDown={handleKeyDown}
          placeholder="向企业知识库提问（例如：X200 故障代码 E1 怎么处理？员工年假有多少天？）..."
          rows={1}
          disabled={disabled}
          style={{
            width: '100%',
            border: 'none',
            outline: 'none',
            resize: 'none',
            fontSize: 14.5,
            lineHeight: 1.6,
            color: '#09090b',
            background: 'transparent',
            fontFamily: 'inherit',
            padding: '2px 0 6px',
            maxHeight: 180,
            overflowY: 'auto',
          }}
        />

        {/* Bottom Toolbar inside Card */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingTop: 8,
            borderTop: '1px solid #f4f4f5',
            marginTop: 4,
          }}
        >
          {/* Left Actions / Mode Toggle */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Tooltip
              title={
                mode === 'fast'
                  ? '当前为快速模式：Router 意图识别 + 极速召回。点击切换为深度推理。'
                  : '当前为深度模式：多轮工具迭代 + 交叉验证。点击切换为快速模式。'
              }
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onModeChange(mode === 'fast' ? 'deep' : 'fast');
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  background: mode === 'deep' ? '#09090b' : '#f4f4f5',
                  color: mode === 'deep' ? '#ffffff' : '#52525b',
                  border: mode === 'deep' ? '1px solid #09090b' : '1px solid #e4e4e7',
                  padding: '4px 10px',
                  borderRadius: 20,
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                }}
              >
                {mode === 'fast' ? (
                  <>
                    <ThunderboltOutlined style={{ fontSize: 12 }} />
                    <span>快速模式</span>
                  </>
                ) : (
                  <>
                    <CompassOutlined style={{ fontSize: 12 }} />
                    <span>深度推理</span>
                  </>
                )}
              </button>
            </Tooltip>

            {hasContent && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onChange('');
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  background: 'transparent',
                  border: 'none',
                  color: '#a1a1aa',
                  fontSize: 12,
                  cursor: 'pointer',
                  padding: '2px 6px',
                  borderRadius: 4,
                }}
                onMouseEnter={(e) => (e.currentTarget.style.color = '#09090b')}
                onMouseLeave={(e) => (e.currentTarget.style.color = '#a1a1aa')}
              >
                <CloseCircleFilled style={{ fontSize: 12 }} />
                <span>清空</span>
              </button>
            )}
          </div>

          {/* Right Actions / Context Ring + Send or Stop Button */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {ctxUsage && <ContextRing usage={ctxUsage} />}
            {loading ? (
              <Tooltip title="停止生成">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onStop();
                  }}
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: '50%',
                    background: '#09090b',
                    color: '#ffffff',
                    border: 'none',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    transition: 'transform 0.15s ease',
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.transform = 'scale(1.08)')}
                  onMouseLeave={(e) => (e.currentTarget.style.transform = 'scale(1)')}
                >
                  <StopFilled style={{ fontSize: 12 }} />
                </button>
              </Tooltip>
            ) : (
              <Tooltip title={hasContent ? '发送 (Enter)' : '请输入问题'}>
                <button
                  type="button"
                  disabled={!hasContent || disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (hasContent && !disabled) onSend();
                  }}
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: '50%',
                    background: hasContent ? '#09090b' : '#f4f4f5',
                    color: hasContent ? '#ffffff' : '#d4d4d8',
                    border: hasContent ? '1px solid #09090b' : '1px solid #e4e4e7',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: hasContent ? 'pointer' : 'not-allowed',
                    transition: 'all 0.15s cubic-bezier(0.16, 1, 0.3, 1)',
                  }}
                  onMouseEnter={(e) => {
                    if (hasContent) e.currentTarget.style.transform = 'scale(1.08)';
                  }}
                  onMouseLeave={(e) => {
                    if (hasContent) e.currentTarget.style.transform = 'scale(1)';
                  }}
                >
                  <ArrowUpOutlined style={{ fontSize: 13, strokeWidth: 2 }} />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Sub-label */}
      <div
        style={{
          textAlign: 'center',
          fontSize: 11,
          color: '#a1a1aa',
          marginTop: 8,
          userSelect: 'none',
        }}
      >
        企业知识库 Agent · 回答均附带精确证据溯源 · Enter 发送，Shift + Enter 换行
      </div>
    </div>
  );
}
