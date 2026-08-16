'use client';

import React, { useState } from 'react';
import { Spin } from 'antd';
import {
  LoadingOutlined,
  CheckOutlined,
  CloseOutlined,
  DownOutlined,
  RightOutlined,
} from '@ant-design/icons';

export interface ToolTraceItem {
  name: string;
  arguments: string;
  ok: boolean;
  result?: string;
}

export type ThinkingState = 'idle' | 'searching' | 'found' | 'generating' | 'done';

interface ThinkingProcessProps {
  thinking: ThinkingState;
  trace: ToolTraceItem[];
  loading: boolean;
}

export function ThinkingProcess({ thinking, trace, loading }: ThinkingProcessProps) {
  // 默认折叠，不占用宝贵的聊天视窗空间
  const [expanded, setExpanded] = useState(false);

  // 如果未在加载且无轨迹，则不渲染
  if (!loading && trace.length === 0) return null;

  return (
    <div
      style={{
        margin: '8px 0 12px',
        background: '#ffffff',
        border: '1px solid #e4e4e7',
        borderRadius: 6,
        overflow: 'hidden',
        fontSize: 12,
        transition: 'all 0.15s ease',
      }}
    >
      {/* Compact Header Bar (默认高度仅约 32px) */}
      <div
        onClick={() => {
          if (trace.length > 0) setExpanded(!expanded);
        }}
        style={{
          padding: '6px 12px',
          background: loading ? '#fafafa' : '#ffffff',
          borderBottom: expanded && trace.length > 0 ? '1px solid #f4f4f5' : 'none',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          cursor: trace.length > 0 ? 'pointer' : 'default',
          userSelect: 'none',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {loading ? (
            <Spin indicator={<LoadingOutlined style={{ fontSize: 12, color: '#09090b' }} spin />} />
          ) : (
            <CheckOutlined style={{ color: '#09090b', fontSize: 11 }} />
          )}

          <span style={{ fontWeight: 500, color: '#09090b' }}>
            {thinking === 'searching' && '正在检索知识库...'}
            {thinking === 'found' && '已找到相关证据，正在验证...'}
            {thinking === 'generating' && '正在生成回答...'}
            {thinking === 'done' && '检索与校验已完成'}
            {thinking === 'idle' && '工具调用轨迹'}
          </span>

          {trace.length > 0 && (
            <span
              style={{
                fontSize: 10,
                padding: '0 5px',
                borderRadius: 4,
                background: '#f4f4f5',
                color: '#71717a',
                border: '1px solid #e4e4e7',
              }}
            >
              {trace.length} 次调度
            </span>
          )}
        </div>

        {trace.length > 0 && (
          <div style={{ color: '#a1a1aa', fontSize: 11, display: 'flex', alignItems: 'center', gap: 4 }}>
            <span>{expanded ? '收起详情' : '展开轨迹'}</span>
            {expanded ? <DownOutlined style={{ fontSize: 8 }} /> : <RightOutlined style={{ fontSize: 8 }} />}
          </div>
        )}
      </div>

      {/* Expanded Trace Details (限高 200px + 内部滚动条，杜绝撑大整个页面) */}
      {expanded && trace.length > 0 && (
        <div style={{ padding: '8px 12px', background: '#fafafa', maxHeight: 200, overflowY: 'auto' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {trace.map((item, idx) => (
              <div
                key={idx}
                style={{
                  background: '#ffffff',
                  border: '1px solid #e4e4e7',
                  borderRadius: 4,
                  padding: '6px 8px',
                  fontSize: 11,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 3 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    {item.ok ? (
                      <CheckOutlined style={{ color: '#09090b', fontSize: 10 }} />
                    ) : (
                      <CloseOutlined style={{ color: '#71717a', fontSize: 10 }} />
                    )}
                    <span style={{ fontWeight: 600, color: '#09090b', fontFamily: 'monospace' }}>
                      {item.name}
                    </span>
                  </div>
                  <span
                    style={{
                      fontSize: 9,
                      padding: '0 4px',
                      borderRadius: 3,
                      background: '#f4f4f5',
                      color: '#71717a',
                      border: '1px solid #e4e4e7',
                    }}
                  >
                    {item.ok ? '成功' : '异常'}
                  </span>
                </div>

                {/* Arguments */}
                {item.arguments && (
                  <div
                    style={{
                      background: '#fafafa',
                      border: '1px solid #f4f4f5',
                      borderRadius: 3,
                      padding: '3px 6px',
                      fontSize: 10,
                      fontFamily: 'monospace',
                      color: '#52525b',
                      marginBottom: item.result ? 3 : 0,
                      wordBreak: 'break-all',
                    }}
                  >
                    <span style={{ color: '#a1a1aa', marginRight: 4 }}>参数:</span>
                    {item.arguments}
                  </div>
                )}

                {/* Result Snippet */}
                {item.result && (
                  <div
                    style={{
                      background: '#f4f4f5',
                      borderRadius: 3,
                      padding: '3px 6px',
                      fontSize: 10,
                      color: '#71717a',
                      maxHeight: 50,
                      overflowY: 'auto',
                      lineHeight: 1.4,
                    }}
                  >
                    <span style={{ color: '#a1a1aa', marginRight: 4 }}>返回:</span>
                    {item.result.slice(0, 160)}
                    {item.result.length > 160 ? '...' : ''}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
