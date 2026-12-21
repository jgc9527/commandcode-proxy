import { useState } from 'react';
import { Button, Card, Tabs, message, theme } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import { copyToClipboard } from '@/utils/clipboard';

const ENDPOINTS = [
  ['POST', '/v1/chat/completions', 'OpenAI Chat Completions', '流式 / 非流式、工具调用、多模态图片'],
  ['POST', '/v1/responses', 'OpenAI Responses', 'Codex 等使用 Responses 协议的客户端'],
  ['POST', '/v1/messages', 'Anthropic Messages', 'Claude Code 与 Anthropic SDK'],
  ['GET', '/v1/models', 'OpenAI Models', '当前模型目录（Provider API 缓存）'],
  ['GET', '/health', '—', '存活检查，返回 OK'],
];

const TABS: { key: string; label: string; code: (base: string) => string }[] = [
  { key: 'curl', label: 'cURL', code: (b) => `curl ${b}/v1/chat/completions \\
  -H "Authorization: Bearer user_xxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "deepseek/deepseek-v4-flash",
    "messages": [{"role": "user", "content": "hello"}],
    "stream": true
  }'` },
  { key: 'openai', label: 'OpenAI SDK', code: (b) => `from openai import OpenAI

client = OpenAI(
    api_key="user_xxxxxxxxx",
    base_url="${b}/v1",
)

resp = client.chat.completions.create(
    model="deepseek/deepseek-v4-flash",
    messages=[{"role": "user", "content": "hello"}],
    stream=True,
)
for chunk in resp:
    print(chunk.choices[0].delta.content or "", end="")` },
  { key: 'anthropic', label: 'Anthropic SDK', code: (b) => `import anthropic

client = anthropic.Anthropic(
    api_key="user_xxxxxxxxx",
    base_url="${b}",
)

message = client.messages.create(
    model="claude-sonnet-4-6",
    max_tokens=1024,
    messages=[{"role": "user", "content": "hello"}],
)
print(message.content[0].text)` },
  { key: 'claude', label: 'Claude Code', code: (b) => `export ANTHROPIC_BASE_URL=${b}
export ANTHROPIC_AUTH_TOKEN=user_xxxxxxxxx
claude` },
  { key: 'codex', label: 'Codex', code: (b) => `# ~/.codex/config.toml
model = "gpt-5.3-codex"
model_provider = "ccp"

[model_providers.ccp]
name = "Command Code Proxy"
base_url = "${b}/v1"
wire_api = "responses"
env_key = "CCP_API_KEY"

# 然后：export CCP_API_KEY=user_xxxxxxxxx` },
  { key: 'cursor', label: 'Cursor', code: (b) => `Override OpenAI Base URL:  ${b}/v1
API Key:                   user_xxxxxxxxx
Model:                     从「模型」页复制` },
];

export default function ConnectPage() {
  const { token } = theme.useToken();
  const base = `${window.location.protocol}//${window.location.host}`;
  const [msg, ctx] = message.useMessage();
  const [tab, setTab] = useState('curl');
  const copy = (text: string) => { copyToClipboard(text).then((ok) => { if (ok) msg.success('已复制'); else msg.error('复制失败：浏览器禁止访问剪贴板，请手动选中复制'); }); };
  const cur = TABS.find((t) => t.key === tab)!;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {ctx}
      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <h2 style={{ margin: '0 0 16px', fontSize: 16, fontWeight: 600 }}>Base URL</h2>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 14px', background: token.colorFillTertiary, border: `1px solid ${token.colorSplit}`, borderRadius: 8, fontFamily: 'monospace', fontSize: 13 }}>
          <span>{base}/v1</span>
          <Button size="small" icon={<CopyOutlined />} onClick={() => copy(`${base}/v1`)}>复制</Button>
        </div>
        <div style={{ marginTop: 12, fontSize: 12, color: token.colorTextTertiary }}>API 密钥即你的 Command Code 密钥（以 <span style={{ fontFamily: 'monospace' }}>user_</span> 开头），随请求通过 <span style={{ fontFamily: 'monospace' }}>Authorization: Bearer</span> 或 <span style={{ fontFamily: 'monospace' }}>x-api-key</span> 传递。通过控制台「账号」页绑定的账号密钥保存在本机 <span style={{ fontFamily: 'monospace' }}>config.json</span>，仅在请求未携带密钥时作为兜底。</div>
      </Card>

      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <h2 style={{ margin: '0 0 16px', fontSize: 16, fontWeight: 600 }}>端点</h2>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead><tr>{['方法', '路径', '协议', '说明'].map((h) => <th key={h} style={{ textAlign: 'left', fontWeight: 500, color: token.colorTextTertiary, fontSize: 12, padding: '8px 10px', borderBottom: `1px solid ${token.colorSplit}` }}>{h}</th>)}</tr></thead>
            <tbody>
              {ENDPOINTS.map(([m, p, pr, d]) => (
                <tr key={p}>
                  <td style={{ padding: '11px 10px', borderBottom: `1px solid ${token.colorSplit}` }}><span style={{ fontSize: 12, padding: '2px 8px', borderRadius: 4, border: `1px solid ${m === 'POST' ? '#91caff' : '#b7eb8f'}`, background: m === 'POST' ? '#e6f4ff' : '#f6ffed', color: m === 'POST' ? '#1677ff' : '#389e0d' }}>{m}</span></td>
                  <td style={{ padding: '11px 10px', borderBottom: `1px solid ${token.colorSplit}`, fontFamily: 'monospace', fontSize: 12 }}>{p}</td>
                  <td style={{ padding: '11px 10px', borderBottom: `1px solid ${token.colorSplit}` }}>{pr}</td>
                  <td style={{ padding: '11px 10px', borderBottom: `1px solid ${token.colorSplit}`, color: token.colorTextTertiary }}>{d}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <h2 style={{ margin: '0 0 16px', fontSize: 16, fontWeight: 600 }}>客户端接入</h2>
        <Tabs activeKey={tab} onChange={setTab} items={TABS.map((t) => ({ key: t.key, label: t.label }))} />
        <div style={{ position: 'relative' }}>
          <pre style={{ margin: 0, background: token.colorFillTertiary, border: `1px solid ${token.colorSplit}`, borderRadius: 8, padding: '14px 16px', fontFamily: 'monospace', fontSize: 12, lineHeight: '20px', overflowX: 'auto', color: token.colorText }}>{cur.code(base)}</pre>
          <Button size="small" icon={<CopyOutlined />} onClick={() => copy(cur.code(base))} style={{ position: 'absolute', top: 10, right: 10 }}>复制</Button>
        </div>
      </Card>
    </div>
  );
}
