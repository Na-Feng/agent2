'use client';

import React, { useState, useRef, useEffect } from 'react';
import { Tooltip } from 'antd';
import {
  ArrowUpOutlined,
  StopFilled,
  ThunderboltOutlined,
  CompassOutlined,
  CloseCircleFilled,
} from '@ant-design/icons';

interface ChatInputProps {
  value: string;
  onChange: (val: string) => void;
  onSend: (text?: string) => void;
  onStop: () => void;
  loading: boolean;
  mode: 'fast' | 'deep';
  onModeChange: (mode: 'fast' | 'deep') => void;
  disabled?: boolean;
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

          {/* Right Actions / Send or Stop Button */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
