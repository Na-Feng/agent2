'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  SearchOutlined,
  SafetyOutlined,
  ThunderboltOutlined,
  CheckCircleFilled,
  LoadingOutlined,
  DownOutlined,
  RightOutlined,
  ClockCircleOutlined,
  FileSearchOutlined,
  GlobalOutlined,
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

const TOOL_LABEL: Record<string, { label: string; icon: React.ReactNode }> = {
  search_knowledge: { label: '检索知识库', icon: <FileSearchOutlined /> },
  search_knowledge_base: { label: '检索知识库', icon: <FileSearchOutlined /> },
  fetch_url: { label: '获取实时信息', icon: <GlobalOutlined /> },
  get_current_time: { label: '获取时间', icon: <ClockCircleOutlined /> },
  calculator: { label: '计算', icon: <ThunderboltOutlined /> },
};

function humanizeTrace(item: ToolTraceItem) {
  const cfg = TOOL_LABEL[item.name] ?? { label: item.name, icon: <SearchOutlined /> };
  let argPreview = '';
  try {
    const args = JSON.parse(item.arguments || '{}');
    const v = args.query || args.question || args.q || args.keyword || args.url || args.expression || '';
    if (typeof v === 'string' && v) argPreview = v.length > 28 ? v.slice(0, 28) + '…' : v;
  } catch {
    argPreview = item.arguments.slice(0, 28);
  }
  return { ...cfg, argPreview };
}

export function ThinkingProcess({ thinking, trace, loading }: ThinkingProcessProps) {
  const [expanded, setExpanded] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const startRef = useRef<number | null>(null);

  // 计时：loading 开始时记录起点（默认收起，不自动展开，需用户手动点开）
  useEffect(() => {
    if (loading) {
      startRef.current = Date.now();
      setElapsed(0);
      const t = setInterval(() => {
        if (startRef.current) setElapsed(Math.floor((Date.now() - startRef.current) / 1000));
      }, 500);
      return () => clearInterval(t);
    } else if (startRef.current) {
      setElapsed(Math.floor((Date.now() - startRef.current) / 1000));
    }
  }, [loading]);

  const hasTrace = trace.length > 0;
  const isIdle = !loading && !hasTrace;
  if (isIdle) return null;

  const title = loading
    ? thinking === 'searching'
      ? '正在思考…'
      : thinking === 'found'
        ? '正在校验证据…'
        : thinking === 'generating'
          ? '正在组织答案…'
          : '思考中…'
    : `已思考 ${elapsed > 0 ? `${elapsed} 秒` : '片刻'}`;

  const statusIcon = loading ? (
    <span style={{ width: 18, height: 18, borderRadius: '50%', background: '#09090b', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <LoadingOutlined style={{ color: '#fff', fontSize: 10 }} spin />
    </span>
  ) : (
    <span style={{ width: 18, height: 18, borderRadius: '50%', background: '#f4f4f5', border: '1px solid #e4e4e7', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <CheckCircleFilled style={{ color: '#09090b', fontSize: 11 }} />
    </span>
  );

  return (
    <div
      style={{
        margin: '10px 0 14px',
        border: '1px solid #e4e4e7',
        borderRadius: 12,
        background: '#ffffff',
        overflow: 'hidden',
        boxShadow: loading ? '0 2px 10px rgba(0,0,0,0.04)' : 'none',
        transition: 'all 0.2s ease',
      }}
    >
      {/* Header — ChatGPT 风格：单行、可折叠、带用时 */}
      <button
        type="button"
        onClick={() => hasTrace && setExpanded((v) => !v)}
        disabled={!hasTrace}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '10px 12px',
          background: loading ? '#fafafa' : '#ffffff',
          border: 'none',
          borderBottom: expanded && hasTrace ? '1px solid #f4f4f5' : 'none',
          cursor: hasTrace ? 'pointer' : 'default',
          textAlign: 'left',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {statusIcon}
          <span style={{ fontSize: 13, fontWeight: 600, color: '#09090b', whiteSpace: 'nowrap' }}>{title}</span>
          {!loading && hasTrace && (
            <span style={{ fontSize: 11, padding: '1px 6px', borderRadius: 20, background: '#f4f4f5', color: '#71717a', border: '1px solid #e4e4e7', whiteSpace: 'nowrap' }}>
              {trace.length} 步
            </span>
          )}
          {loading && (
            <span style={{ display: 'inline-flex', gap: 3, marginLeft: 2 }} aria-hidden>
              <i style={{ width: 4, height: 4, borderRadius: '50%', background: '#09090b', opacity: 0.9, animation: 'typingBounce 1.2s ease-in-out infinite' }} />
              <i style={{ width: 4, height: 4, borderRadius: '50%', background: '#09090b', opacity: 0.9, animation: 'typingBounce 1.2s ease-in-out 0.2s infinite' }} />
              <i style={{ width: 4, height: 4, borderRadius: '50%', background: '#09090b', opacity: 0.9, animation: 'typingBounce 1.2s ease-in-out 0.4s infinite' }} />
            </span>
          )}
        </span>
        {hasTrace && (
          <span style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#a1a1aa', fontSize: 11, flexShrink: 0 }}>
            <span style={{ display: 'none' /* 移动端隐藏文字 */ } as any}>{expanded ? '收起' : '展开'}</span>
            {expanded ? <DownOutlined style={{ fontSize: 10 }} /> : <RightOutlined style={{ fontSize: 10 }} />}
          </span>
        )}
      </button>

      {/* 时间线 — 展开时 */}
      {expanded && hasTrace && (
        <div style={{ padding: '10px 12px 12px', background: '#fcfcfc' }}>
          <div style={{ position: 'relative', paddingLeft: 22 }}>
            {/* 竖线 */}
            <div style={{ position: 'absolute', left: 7, top: 8, bottom: 8, width: 1.5, background: '#e4e4e7', borderRadius: 1 }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {trace.map((item, idx) => {
                const h = humanizeTrace(item);
                const isLast = idx === trace.length - 1;
                const doing = loading && isLast && !item.ok;
                return (
                  <div key={idx} style={{ position: 'relative', display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                    {/* 圆点 */}
                    <span
                      style={{
                        position: 'absolute',
                        left: -22 + 2,
                        top: 2,
                        width: 12,
                        height: 12,
                        borderRadius: '50%',
                        background: doing ? '#09090b' : item.ok ? '#09090b' : '#ffffff',
                        border: doing ? '2px solid #09090b' : item.ok ? '2px solid #09090b' : '2px solid #d4d4d8',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        boxShadow: doing ? '0 0 0 3px rgba(9,9,11,0.12)' : 'none',
                        flexShrink: 0,
                      }}
                    >
                      {doing ? (
                        <LoadingOutlined style={{ color: '#fff', fontSize: 7 }} spin />
                      ) : item.ok ? (
                        <span style={{ width: 4, height: 4, borderRadius: '50%', background: '#fff' }} />
                      ) : (
                        <span style={{ width: 4, height: 4, borderRadius: '50%', background: '#d4d4d8' }} />
                      )}
                    </span>
                    <div style={{ flex: 1, minWidth: 0, background: '#ffffff', border: '1px solid #e4e4e7', borderRadius: 8, padding: '7px 10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: h.argPreview ? 4 : 0 }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: '#09090b' }}>
                          <span style={{ color: '#71717a', fontSize: 11 }}>{h.icon}</span>
                          {h.label}
                        </span>
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 6px',
                            borderRadius: 20,
                            background: doing ? '#09090b' : item.ok ? '#f4f4f5' : '#fef2f2',
                            color: doing ? '#fff' : item.ok ? '#52525b' : '#991b1b',
                            border: `1px solid ${doing ? '#09090b' : item.ok ? '#e4e4e7' : '#fecaca'}`,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {doing ? '进行中' : item.ok ? '完成' : '异常'}
                        </span>
                      </div>
                      {h.argPreview && (
                        <div style={{ fontSize: 11, color: '#52525b', lineHeight: 1.5, display: 'flex', gap: 6 }}>
                          <span style={{ color: '#a1a1aa', flexShrink: 0 }}>查询</span>
                          <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', background: '#fafafa', border: '1px solid #f4f4f5', borderRadius: 4, padding: '1px 6px', wordBreak: 'break-all' }}>
                            {h.argPreview}
                          </span>
                        </div>
                      )}
                      {item.result && (
                        <div style={{ marginTop: 5, fontSize: 11, color: '#71717a', lineHeight: 1.5, maxHeight: 56, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', background: '#fcfcfc', borderRadius: 4, padding: '4px 6px' }}>
                          {item.result.slice(0, 180)}
                          {item.result.length > 180 ? '…' : ''}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#a1a1aa' }}>
            <SafetyOutlined style={{ fontSize: 11 }} />
            检索结果已做证据校验，回答中的 [1][2] 可点击溯源原文
          </div>
        </div>
      )}

      {/* 空轨迹但在思考中：给一个轻量占位，避免“假死” */}
      {expanded && !hasTrace && loading && (
        <div style={{ padding: '10px 12px', background: '#fcfcfc', borderTop: '1px solid #f4f4f5', fontSize: 12, color: '#71717a', display: 'flex', alignItems: 'center', gap: 8 }}>
          <SearchOutlined style={{ color: '#a1a1aa' }} />
          正在理解提问并规划检索…
        </div>
      )}

      <style>{`@keyframes typingBounce{0%,80%,100%{transform:scale(0.7);opacity:0.5}40%{transform:scale(1);opacity:1}}`}</style>
    </div>
  );
}
