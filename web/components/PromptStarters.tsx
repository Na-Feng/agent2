'use client';

import React from 'react';
import {
  ToolOutlined,
  BookOutlined,
  CompassOutlined,
  ThunderboltOutlined,
  RightOutlined,
} from '@ant-design/icons';

interface PromptStartersProps {
  onSelect: (prompt: string) => void;
}

const STARTER_ITEMS = [
  {
    icon: <ToolOutlined style={{ fontSize: 18, color: '#09090b' }} />,
    title: '产品故障与排查',
    tag: '售后诊断',
    prompt: 'X200 出现故障代码 E1 怎么处理？',
    description: '快速检索操作手册与故障排查手册，获取标准处置步骤',
  },
  {
    icon: <BookOutlined style={{ fontSize: 18, color: '#09090b' }} />,
    title: '规章制度与流程',
    tag: '行政/人事',
    prompt: '员工年假有多少天？出差住宿报销标准是多少？',
    description: '查询公司行政、考勤、差旅及费用报销管理条例',
  },
  {
    icon: <CompassOutlined style={{ fontSize: 18, color: '#09090b' }} />,
    title: '文档要点提炼',
    tag: '内容归纳',
    prompt: '请帮我总结售后支持手册中的常见问题及解决办法',
    description: '智能扫描相关长文档章节，提炼核心结论与排障清单',
  },
  {
    icon: <ThunderboltOutlined style={{ fontSize: 18, color: '#09090b' }} />,
    title: '技术规格与参数对比',
    tag: '产品对比',
    prompt: '对比不同产品型号的规格参数与适用场景',
    description: '跨文档提取并结构化对比不同设备与组件的核心参数',
  },
];

export function PromptStarters({ onSelect }: PromptStartersProps) {
  return (
    <div style={{ maxWidth: 820, margin: '48px auto 24px', padding: '0 20px' }}>
      {/* Hero Banner */}
      <div style={{ textAlign: 'center', marginBottom: 36 }}>
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            background: '#f4f4f5',
            border: '1px solid #e4e4e7',
            padding: '3px 10px',
            borderRadius: 16,
            fontSize: 12,
            color: '#52525b',
            marginBottom: 16,
          }}
        >
          <span>私有知识库增强 · 证据链精准溯源</span>
        </div>

        <h1 style={{ fontSize: 26, fontWeight: 700, color: '#09090b', marginBottom: 10, letterSpacing: -0.4 }}>
          您好，我是企业智能助手
        </h1>
        <p style={{ fontSize: 14, color: '#71717a', maxWidth: 520, margin: '0 auto', lineHeight: 1.6 }}>
          您可以向我询问企业内部规章、产品手册或操作指引，每个结论均由知识库提供证据支持。
        </p>
      </div>

      {/* Grid of Starter Cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(350px, 1fr))',
          gap: 14,
        }}
      >
        {STARTER_ITEMS.map((item, idx) => (
          <div
            key={idx}
            onClick={() => onSelect(item.prompt)}
            style={{
              background: '#ffffff',
              border: '1px solid #e4e4e7',
              borderRadius: 8,
              padding: '16px 18px',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = '#09090b';
              e.currentTarget.style.boxShadow = '0 4px 12px rgba(0, 0, 0, 0.05)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = '#e4e4e7';
              e.currentTarget.style.boxShadow = 'none';
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <div
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: 6,
                      background: '#f4f4f5',
                      border: '1px solid #e4e4e7',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {item.icon}
                  </div>
                  <span style={{ fontSize: 14, fontWeight: 600, color: '#09090b' }}>
                    {item.title}
                  </span>
                </div>
                <span
                  style={{
                    fontSize: 11,
                    padding: '1px 6px',
                    borderRadius: 4,
                    background: '#f4f4f5',
                    color: '#71717a',
                    border: '1px solid #e4e4e7',
                  }}
                >
                  {item.tag}
                </span>
              </div>

              <div style={{ fontSize: 13, color: '#27272a', fontWeight: 500, marginBottom: 4, lineHeight: 1.5 }}>
                “{item.prompt}”
              </div>
              <div style={{ fontSize: 12, color: '#71717a', lineHeight: 1.4 }}>
                {item.description}
              </div>
            </div>

            <div
              style={{
                marginTop: 12,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 4,
                fontSize: 12,
                color: '#09090b',
                fontWeight: 500,
              }}
            >
              <span>提问</span>
              <RightOutlined style={{ fontSize: 10 }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
