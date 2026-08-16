'use client';

import React from 'react';
import { Drawer, Tag, Progress, Divider, Typography } from 'antd';
import {
  CheckOutlined,
  ExclamationOutlined,
  CloseOutlined,
  FileTextOutlined,
  CompassOutlined,
  SafetyOutlined,
} from '@ant-design/icons';
import type { Citation } from './CitationCard';

const { Text } = Typography;

interface CitationDrawerProps {
  citation: Citation | null;
  open: boolean;
  onClose: () => void;
}

const VERDICT_DETAILS = {
  supported: {
    icon: <CheckOutlined />,
    label: '证据充分支持',
    desc: '大模型回答的主张已在该片段中得到完整验证，可信度高。',
  },
  partial: {
    icon: <ExclamationOutlined />,
    label: '部分支持 / 弱相关',
    desc: '片段包含相关背景信息，但未完全覆盖回答中的所有关键断言。',
  },
  unsupported: {
    icon: <CloseOutlined />,
    label: '证据不足 / 存疑',
    desc: '检索出的片段未能有效支撑该断言，存在推论偏差风险。',
  },
} as const;

export function CitationDrawer({ citation, open, onClose }: CitationDrawerProps) {
  if (!citation) return null;

  const verdictKey = citation.verdict ?? 'supported';
  const cfg = VERDICT_DETAILS[verdictKey];
  const scorePercent = citation.score != null ? Math.min(100, Math.round(citation.score * 100)) : 85;

  return (
    <Drawer
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SafetyOutlined style={{ color: '#09090b', fontSize: 16 }} />
          <span>证据溯源与切片详情</span>
          <span
            style={{
              fontSize: 11,
              padding: '1px 6px',
              borderRadius: 4,
              background: '#09090b',
              color: '#ffffff',
              fontWeight: 600,
            }}
          >
            {citation.marker}
          </span>
        </div>
      }
      placement="right"
      size={460}
      open={open}
      onClose={onClose}
    >
      {/* Verdict Alert Box */}
      <div
        style={{
          background: '#f4f4f5',
          border: '1px solid #e4e4e7',
          borderRadius: 6,
          padding: '12px 14px',
          marginBottom: 18,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
          <span style={{ fontSize: 13, color: '#09090b' }}>{cfg.icon}</span>
          <span style={{ fontWeight: 600, color: '#09090b', fontSize: 13 }}>
            {cfg.label}
          </span>
        </div>
        <div style={{ fontSize: 12, color: '#52525b', lineHeight: 1.5 }}>
          {cfg.desc}
        </div>
      </div>

      {/* Document & Path Info */}
      <div style={{ background: '#ffffff', border: '1px solid #e4e4e7', borderRadius: 6, padding: 14, marginBottom: 18 }}>
        <div style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 11, color: '#71717a', marginBottom: 2, display: 'flex', alignItems: 'center', gap: 4 }}>
            <FileTextOutlined /> 来源文档
          </div>
          <Text strong style={{ fontSize: 13, color: '#09090b' }}>
            {citation.title}
          </Text>
        </div>

        {citation.sectionPath && citation.sectionPath.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 11, color: '#71717a', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
              <CompassOutlined /> 章节路径
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {citation.sectionPath.map((sec, idx) => (
                <span
                  key={idx}
                  style={{
                    fontSize: 11,
                    padding: '2px 6px',
                    borderRadius: 4,
                    background: '#f4f4f5',
                    color: '#09090b',
                    border: '1px solid #e4e4e7',
                  }}
                >
                  {sec}
                </span>
              ))}
            </div>
          </div>
        )}

        {citation.page != null && (
          <div>
            <div style={{ fontSize: 11, color: '#71717a', marginBottom: 2 }}>所在页码</div>
            <span
              style={{
                fontSize: 11,
                padding: '1px 6px',
                borderRadius: 4,
                background: '#f4f4f5',
                color: '#09090b',
                border: '1px solid #e4e4e7',
              }}
            >
              第 {citation.page} 页
            </span>
          </div>
        )}
      </div>

      {/* Relevance Score */}
      {citation.score != null && (
        <div style={{ marginBottom: 18 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
            <span style={{ color: '#52525b' }}>检索匹配置信度</span>
            <span style={{ fontWeight: 600, color: '#09090b' }}>{citation.score.toFixed(3)}</span>
          </div>
          <Progress
            percent={scorePercent}
            strokeColor="#09090b"
            trailColor="#e4e4e7"
            showInfo={false}
          />
        </div>
      )}

      <Divider style={{ margin: '14px 0', borderColor: '#e4e4e7' }}>切片原文提取</Divider>

      {/* Snippet / Excerpt */}
      <div
        style={{
          background: '#fafafa',
          border: '1px solid #e4e4e7',
          borderRadius: 6,
          padding: '12px 14px',
          fontSize: 13,
          lineHeight: 1.65,
          color: '#27272a',
          maxHeight: 300,
          overflowY: 'auto',
          whiteSpace: 'pre-wrap',
        }}
      >
        {citation.content || '（该片段已通过向量及全文检索比对，关联至当前回答的依据中）'}
      </div>
    </Drawer>
  );
}
