import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Descriptions, Drawer, Popconfirm, message } from 'antd';
import { api, type KeyState } from '@/services/admin';
import { EmptyHint, Mono, fmtAgo } from '@/components/kit';

export default function KeysPage() {
  const [items, setItems] = useState<KeyState[]>([]);
  const [detail, setDetail] = useState<KeyState | null>(null);
  const [msg, ctx] = message.useMessage();
  const load = useCallback(async () => {
    try { setItems((await api.keys()).items); } catch { /* ignore */ }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);

  const reset = async (k: KeyState) => {
    try { await api.resetKey(k.keyHash); msg.success('已重置，下次请求将重新登记指纹'); setDetail(null); await load(); }
    catch (e: any) { msg.error(e.message || '重置失败'); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {ctx}
      <Alert type="info" showIcon icon={<span style={{ fontSize: 14 }}>ⓘ</span>}
        title={<span>设备指纹由 <b>API 密钥 + 指纹盐</b> 确定性派生：同一密钥在进程重启、多实例、会话过期后始终是同一台设备。修改指纹盐或伪造项目目录会使<b>全部密钥</b>重新派生（见「配置 · 设备指纹」）。</span>} />
      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        {items.length === 0 ? (
          <EmptyHint>还没有密钥状态。任意密钥发起一次请求后，这里就会出现它的设备指纹与登记时间。</EmptyHint>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr>{['密钥', '设备指纹 thumbmark', '设备档案', '初始化', '下次登记', '最近活动', '操作'].map((h) => <th key={h} style={{ textAlign: 'left', fontWeight: 500, color: 'rgba(0,0,0,.45)', fontSize: 12, padding: '8px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {items.map((k) => {
                  const c = (k.components || {}) as any;
                  const profile = c.cpuModel ? `${String(c.cpuModel).replace(/\(R\)|\(TM\)|CPU /g, '').replace(/\s+/g, ' ').trim()} · ${c.memGiB} GB · ${c.timezone || '—'}` : '—';
                  return (
                    <tr key={k.keyHash}>
                      <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{k.keyMask}</Mono></td>
                      <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{k.thumbmark}</Mono></td>
                      <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}>{profile}</td>
                      <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}>{k.initialized ? <span style={{ color: '#389e0d', fontSize: 12, padding: '2px 8px', borderRadius: 4, background: 'rgba(82,196,26,.1)' }}>已登记</span> : <span style={{ fontSize: 12, padding: '2px 8px', borderRadius: 4, background: 'rgba(0,0,0,.04)', color: 'rgba(0,0,0,.65)' }}>待首次请求</span>}</td>
                      <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{k.nextInitInMs != null ? `${Math.floor(k.nextInitInMs / 3600000)}h ${Math.floor((k.nextInitInMs % 3600000) / 60000)}m 后` : '—'}</Mono></td>
                      <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap', color: 'rgba(0,0,0,.45)' }}>{k.lastSeen ? fmtAgo(k.lastSeen) : '未活动'}</td>
                      <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}>
                        <Button type="text" size="small" onClick={() => setDetail(k)}>详情</Button>
                        <Popconfirm title="重置该密钥的设备状态？" description="清除后，下次请求会重新发送指纹登记与 lifecycle 事件（指纹本身不变）。" okText="重置" cancelText="取消" onConfirm={() => reset(k)}>
                          <Button type="text" size="small" danger>重置设备状态</Button>
                        </Popconfirm>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div style={{ marginTop: 14, fontSize: 12, color: 'rgba(0,0,0,.45)' }}>仅列出本进程内出现过的密钥（内存态，重启后由请求重新填充，指纹不会改变）；完整密钥值不回显。</div>
      </Card>

      <Drawer open={!!detail} onClose={() => setDetail(null)} width={600} title={detail ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Mono>{detail.keyMask}</Mono>{detail.initialized && <span style={{ color: '#389e0d', fontSize: 12 }}>已登记</span>}</span> : ''}>
        {detail && (() => {
          const c = (detail.components || {}) as any;
          const hashes: [string, string][] = Object.entries(c).filter(([, v]) => typeof v === 'string' && /^[0-9a-f]{32,64}$/i.test(v)) as any;
          return (
            <>
              <Descriptions column={2} size="small" items={[
                { key: 'a', label: '最近活动', children: detail.lastSeen ? fmtAgo(detail.lastSeen) : '未活动' },
                { key: 'b', label: '下次登记', children: detail.nextInitInMs != null ? `${Math.floor(detail.nextInitInMs / 3600000)}h ${Math.floor((detail.nextInitInMs % 3600000) / 60000)}m 后（8h + 随机抖动）` : '—' },
                { key: 'c', label: '平台 / 架构', children: <Mono>{c.platform} · {c.arch} · {c.osRelease}</Mono> },
                { key: 'd', label: 'CPU', children: c.cpuModel ? `${c.cpuModel} · ${c.cpuCount} 线程` : '—' },
                { key: 'e', label: '内存 / 时区', children: `${c.memGiB} GB · ${c.timezone}` },
                { key: 'f', label: '运行时', children: <Mono>cli · collectorVersion {c.collectorVersion} · isContainer {String(c.isContainer)}</Mono> },
              ]} />
              <h4 style={{ margin: '22px 0 10px', fontSize: 14, fontWeight: 600 }}>thumbmark</h4>
              <div style={{ background: 'rgba(0,0,0,.03)', border: '1px solid rgba(5,5,5,.06)', borderRadius: 8, padding: '12px 16px', fontFamily: 'monospace', fontSize: 11, lineHeight: '19px', wordBreak: 'break-all', color: 'rgba(0,0,0,.65)' }}>{detail.thumbmarkFull}</div>
              <h4 style={{ margin: '22px 0 10px', fontSize: 14, fontWeight: 600 }}>components 哈希</h4>
              <div style={{ background: 'rgba(0,0,0,.03)', border: '1px solid rgba(5,5,5,.06)', borderRadius: 8, padding: '12px 16px', fontFamily: 'monospace', fontSize: 11, lineHeight: '19px', wordBreak: 'break-all', color: 'rgba(0,0,0,.65)' }}>
                {hashes.length ? hashes.map(([k, v]) => <div key={k}><span style={{ color: 'rgba(0,0,0,.45)' }}>{k}</span> {v}</div>) : <span>—</span>}
              </div>
              <div style={{ marginTop: 12, fontSize: 12, color: 'rgba(0,0,0,.45)', lineHeight: 1.7 }}>原始信号值（MachineGuid、MAC、主机名、git 邮箱）只在进程内存中派生，出网的只有上面的哈希。</div>
              <div style={{ marginTop: 16 }}>
                <Popconfirm title="重置该密钥的设备状态？" okText="重置" cancelText="取消" onConfirm={() => reset(detail)}>
                  <Button>重置设备状态</Button>
                </Popconfirm>
              </div>
            </>
          );
        })()}
      </Drawer>
    </div>
  );
}
