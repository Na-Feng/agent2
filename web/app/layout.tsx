import type { Metadata } from 'next';
import './globals.css';
import { ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';

export const metadata: Metadata = {
  title: '企业智能知识库助手 · Enterprise AI Copilot',
  description: '企业级智能知识库与决策问答助手，支持多路混合检索与证据链可信溯源',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body>
        <ConfigProvider
          locale={zhCN}
          theme={{
            token: {
              colorPrimary: '#09090b',
              colorInfo: '#09090b',
              colorSuccess: '#09090b',
              colorWarning: '#52525b',
              colorError: '#09090b',
              borderRadius: 6,
              fontFamily:
                "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Microsoft YaHei', sans-serif",
              colorBgLayout: '#fafafa',
              colorBgContainer: '#ffffff',
              colorBorder: '#e4e4e7',
              colorBorderSecondary: '#f4f4f5',
              colorText: '#09090b',
              colorTextSecondary: '#71717a',
            },
            components: {
              Button: {
                borderRadius: 6,
                controlHeight: 36,
                paddingContentHorizontal: 14,
                defaultBg: '#ffffff',
                defaultBorderColor: '#e4e4e7',
                defaultColor: '#09090b',
                primaryColor: '#ffffff',
                primaryShadow: 'none',
              },
              Card: {
                borderRadiusLG: 8,
              },
              Menu: {
                itemBorderRadius: 6,
              },
              Table: {
                borderRadius: 6,
              },
              Segmented: {
                itemSelectedBg: '#09090b',
                itemSelectedColor: '#ffffff',
                trackBg: '#f4f4f5',
              },
            },
          }}
        >
          {children}
        </ConfigProvider>
      </body>
    </html>
  );
}
