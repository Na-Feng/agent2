'use client';

import React from 'react';
import { Tag, Tooltip } from 'antd';
import {
  RightOutlined,
  FileTextOutlined,
  CheckOutlined,
  MinusOutlined,
  CloseOutlined,
} from '@ant-design/icons';

/** 结构化引用（与后端对齐） */
export interface Citation {
  marker: string;
  id: number;
  title: string;
  sectionPath: string[] | null;
  page: number | null;
  verdict?: 'supported' | 'partial' | 'unsupported';
  score?: number;
  content?: string;
}

const VERDICT_CONFIG = {
  supported: {
    icon: <CheckOutlined style={{ fontSize: 10 }} />,
    label: '证据支持',
  },
  partial: {
    icon: <MinusOutlined style={{ fontSize: 10 }} />,
    label: '部分支持',
  },
  unsupported: {
    icon: <CloseOutlined style={{ fontSize: 10 }} />,
    label: '证据不足',
  },
} as const;

export function CitationCard({
  citation,
  onOpen,
}: {
  citation: Citation;
  onOpen?: (c: Citation) => void;
}) {
  const cfg = VERDICT_CONFIG[citation.verdict ?? 'supported'];

  return (
    <div
      onClick={() => onOpen?.(citation)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 10px',
        margin: '4px 6px 4px 0',
        background: '#ffffff',
        border: '1px solid #e4e4e7',
        borderRadius: 6,
        cursor: 'pointer',
        transition: 'all 0.15s ease',
        fontSize: 12,
        color: '#09090b',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.borderColor = '#09090b';
        e.currentTarget.style.background = '#f4f4f5';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.borderColor = '#e4e4e7';
        e.currentTarget.style.background = '#ffffff';
      }}
    >
      <span
        style={{
          fontSize: 11,
          fontWeight: 600,
          padding: '1px 5px',
          borderRadius: 4,
          background: '#f4f4f5',
          color: '#09090b',
          border: '1px solid #e4e4e7',
          display: 'flex',
          alignItems: 'center',
          gap: 3,
        }}
      >
        {cfg.icon}
        {citation.marker}
      </span>

      <div style={{ display: 'flex', alignItems: 'center', gap: 4, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        <FileTextOutlined style={{ color: '#71717a' }} />
        <span style={{ fontWeight: 500, color: '#09090b' }}>{citation.title}</span>
        {citation.sectionPath && citation.sectionPath.length > 0 && (
          <span style={{ color: '#71717a', fontSize: 11 }}>
            · {citation.sectionPath[citation.sectionPath.length - 1]}
          </span>
        )}
        {citation.page != null && (
          <span style={{ color: '#a1a1aa', fontSize: 11 }}>
            (p{citation.page})
          </span>
        )}
      </div>

      <Tooltip title="点击查看证据详情">
        <RightOutlined style={{ fontSize: 9, color: '#71717a', marginLeft: 2 }} />
      </Tooltip>
    </div>
  );
}

/** 引用列表（回答下方横向展示） */
export function CitationList({
  citations,
  onOpen,
}: {
  citations: Citation[];
  onOpen?: (c: Citation) => void;
}) {
  if (!citations || citations.length === 0) return null;

  return (
    <div
      style={{
        marginTop: 10,
        paddingTop: 8,
        borderTop: '1px solid #f4f4f5',
      }}
    >
      <div style={{ fontSize: 11, fontWeight: 600, color: '#71717a', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
        <span>证据溯源 ({citations.length})</span>
        <span style={{ fontWeight: 400, color: '#a1a1aa', fontSize: 10 }}>· 点击可查看原文切片</span>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap' }}>
        {citations.map((c, idx) => (
          <CitationCard key={c.marker || idx} citation={c} onOpen={onOpen} />
        ))}
      </div>
    </div>
  );
}
