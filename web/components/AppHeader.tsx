'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  MessageOutlined,
  FolderOpenOutlined,
  DashboardOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';

interface AppHeaderProps {
  activeKey?: 'chat' | 'docs' | 'dashboard';
  extraRight?: React.ReactNode;
}

export function AppHeader({ activeKey, extraRight }: AppHeaderProps) {
  const pathname = usePathname();
  const currentKey =
    activeKey ??
    (pathname.includes('/docs')
      ? 'docs'
      : pathname.includes('/dashboard')
      ? 'dashboard'
      : 'chat');

  const navItems = [
    { key: 'chat', label: '智能问答', href: '/', icon: <MessageOutlined /> },
    { key: 'docs', label: '知识库管理', href: '/docs', icon: <FolderOpenOutlined /> },
    { key: 'dashboard', label: '效果监控', href: '/dashboard', icon: <DashboardOutlined /> },
  ];

  return (
    <header
      style={{
        height: 56,
        backgroundColor: '#09090b',
        borderBottom: '1px solid #27272a',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 24px',
        color: '#ffffff',
        zIndex: 50,
        position: 'sticky',
        top: 0,
      }}
    >
      {/* Brand & Title */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div
          style={{
            width: 30,
            height: 30,
            borderRadius: 6,
            background: '#27272a',
            border: '1px solid #3f3f46',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#ffffff',
          }}
        >
          <ThunderboltOutlined style={{ fontSize: 16 }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 14, fontWeight: 700, letterSpacing: -0.2, color: '#fafafa' }}>
            企业智能知识库助手
          </span>
          <span
            style={{
              fontSize: 10,
              padding: '1px 6px',
              borderRadius: 4,
              background: '#27272a',
              color: '#a1a1aa',
              border: '1px solid #3f3f46',
            }}
          >
            ENTERPRISE
          </span>
        </div>
      </div>

      {/* Navigation Pills */}
      <nav
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          background: '#18181b',
          padding: '3px 4px',
          borderRadius: 8,
          border: '1px solid #27272a',
        }}
      >
        {navItems.map((item) => {
          const isActive = currentKey === item.key;
          return (
            <Link
              key={item.key}
              href={item.href}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 14px',
                borderRadius: 6,
                fontSize: 13,
                fontWeight: isActive ? 600 : 500,
                color: isActive ? '#ffffff' : '#a1a1aa',
                background: isActive ? '#27272a' : 'transparent',
                transition: 'all 0.15s ease',
                textDecoration: 'none',
              }}
            >
              <span style={{ fontSize: 13 }}>{item.icon}</span>
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>

      {/* Right side status / extra actions */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        {extraRight}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            background: '#18181b',
            border: '1px solid #27272a',
            padding: '3px 10px',
            borderRadius: 16,
            fontSize: 12,
            color: '#e4e4e7',
          }}
        >
          <span
            style={{
              display: 'inline-block',
              width: 6,
              height: 6,
              borderRadius: '50%',
              backgroundColor: '#ffffff',
            }}
          />
          <span>引擎就绪</span>
        </div>
      </div>
    </header>
  );
}
