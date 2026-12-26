// wire 协议契约：断言发往 CC 上游 /v1/generate 的请求体形状。
// 这类断言是挡住「静默丢消息 / 静默改语义」回归的关键 —— 只看 HTTP 状态码看不出来。
import { test } from 'node:test';
import assert from 'node:assert/strict';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };

/** 取本次请求发往上游的 params.messages */
async function wireMessages(proxy, mock, path, body, headers = AUTH) {
  const r = await proxy.post(path, body, headers);
  await r.text();
  const g = mock.lastGenerate();
  assert.ok(g, '应至少产生一条 /v1/generate（实际: ' + mock.seen.map(s => s.url).join(',') + '）');
  return { status: r.status, params: g.body.params, config: g.body.config, headers: g.headers };
}

// params.system 的形态是 **块数组**，不是字符串 —— 对齐 CLI 的 toWireSystem：
//   toWireSystem(e) { const t = e.length - 1;
//     return e.map((e, n) => ({ type: 'text', text: n < t ? e.text + '\n' : e.text,
//                               ...(e.cache ? { cache_control: { type: 'ephemeral' } } : {}) })); }
// 早先「数组会被上游拒绝」的判断源自一次误诊（真因是 content 为字符串时整条 user 消息
// 丢失，见 convertAnthropicToOpenAI 的注释），已更正。
test('chat：system 提升到 params.system，形态为 CLI 的块数组并自动补稳定前缀断点', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'deepseek/deepseek-v4-flash', stream: true,
      messages: [{ role: 'system', content: 'you are terse' }, { role: 'user', content: 'hi' }],
    });
    assert.deepEqual(params.system, [{ type: 'text', text: 'you are terse', cache_control: { type: 'ephemeral' } }],
      '单个 system 段应序列化为一个文本块（末块不加 \\n）；普通 Chat 无 prompt_cache_key 也应有缓存断点');
    assert.equal(params.messages.length, 1, 'system 不应留在 messages 里');
    assert.equal(params.messages[0].role, 'user');
  } finally { await s.close(); }
});

test('chat：多个 system 段时非末块补 \\n，只给前两块稳定前缀补断点', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true,
      messages: [
        { role: 'system', content: 'first' },
        { role: 'system', content: 'second' },
        { role: 'system', content: 'dynamic tail' },
        { role: 'user', content: 'hi' },
      ],
    });
    assert.deepEqual(params.system, [
      { type: 'text', text: 'first\n', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'second\n', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'dynamic tail' },
    ], '对齐 CLI：前两段打点，后续动态 system 尾部不打点');
  } finally { await s.close(); }
});

test('chat：system 块上的 cache_control 原样下发（CLI 的 systemSections[].cache）', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'cached prefix', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'hi' },
      ],
    });
    assert.deepEqual(params.system, [
      { type: 'text', text: 'cached prefix', cache_control: { type: 'ephemeral' } },
    ]);
  } finally { await s.close(); }
});

test('chat：user 内容包成 [{type:text}] 结构', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }],
    });
    assert.deepEqual(params.messages[0], { role: 'user', content: [{ type: 'text', text: 'hello' }] });
  } finally { await s.close(); }
});

test('chat：assistant 历史按 [reasoning, text, tool-call] 次序回传', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', reasoning_content: 'thinking', content: 'answer',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'result' },
      ],
    });
    const asst = params.messages.find(m => m.role === 'assistant');
    assert.deepEqual(asst.content.map(p => p.type), ['reasoning', 'text', 'tool-call'],
      'CC 校验历史中的 reasoning，且次序必须与 CLI 一致');
    assert.equal(asst.content[0].text, 'thinking');
  } finally { await s.close(); }
});

test('chat：多模态 image_url 转成 CC image 结构', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [{ role: 'user', content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ] }],
    });
    const parts = params.messages[0].content;
    assert.equal(parts.find(p => p.type === 'image').image, 'data:image/png;base64,AAA');
  } finally { await s.close(); }
});

test('messages：Anthropic thinking block 回传为 reasoning_content', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true, messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [
          { type: 'thinking', thinking: 'pondering' },
          { type: 'text', text: 'answer' },
        ] },
        { role: 'user', content: 'again' },
      ],
    }, { 'x-api-key': 'user_test' });
    const asst = params.messages.find(m => m.role === 'assistant');
    assert.deepEqual(asst.content.map(p => p.type), ['reasoning', 'text'],
      'Anthropic 的 thinking 必须转成 reasoning 回传，否则 CC 拒绝多轮');
    assert.equal(asst.content[0].text, 'pondering');
  } finally { await s.close(); }
});

test('responses：带 type 的 input item 正常转换', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/responses', {
      model: 'm', stream: true,
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    });
    assert.deepEqual(params.messages[0], { role: 'user', content: [{ type: 'text', text: 'hello' }] });
  } finally { await s.close(); }
});

test('responses：input 为字符串时等价于单条 user 消息', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/responses', {
      model: 'm', stream: true, input: 'hello',
    });
    assert.deepEqual(params.messages[0], { role: 'user', content: [{ type: 'text', text: 'hello' }] });
  } finally { await s.close(); }
});

test('responses：function_call_output 映射成 tool 消息', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/responses', {
      model: 'm', stream: true, input: [
        { type: 'message', role: 'user', content: 'q' },
        { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'out' },
      ],
    });
    assert.ok(params.messages.some(m => m.role === 'tool'), 'function_call_output 应产出 tool 消息');
  } finally { await s.close(); }
});

// ── 工具名完全不重命名（issue #36 / #37） ──────────────
// wire 协议里没有工具重命名这回事。CLI 的 toWireToolName 只服务于「重放自家退役
// 工具名的旧会话」（tool_search 在 CLI 里 visible:()=>false，从不进声明）；反代没有
// catalog、没有退役名，因此声明与消息都必须原样透传 —— 只要有一处改名，下游就会按
// 自己声明的名字派发不到工具。
test('tools 声明不做名字重写（CLI 的 toWireTools 是原样 map）', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [{ role: 'user', content: 'q' }],
      tools: ['bash_output', 'read_multiple_files', 'tool_search'].map(n => ({
        type: 'function', function: { name: n, description: '', parameters: { type: 'object', properties: {} } },
      })),
    });
    assert.deepEqual(params.tools.map(t => t.name), ['bash_output', 'read_multiple_files', 'tool_search'],
      '客户端声明的名字必须原样下发，否则客户端按自己的声明找不到工具');
  } finally { await s.close(); }
});

test('tool_search 在 tool-call 里也**不**被重写（不套用 CLI 自家的退役名归一化）', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'tool_search', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'r' },
      ],
      tools: [{ type: 'function', function: { name: 'tool_search', parameters: { type: 'object', properties: {} } } }],
    });
    const call = params.messages.find(m => m.role === 'assistant').content.find(p => p.type === 'tool-call');
    assert.equal(call.toolName, 'tool_search',
      '客户端声明的就是 tool_search，消息里必须还是它；改成 search_tools 下游就派发不到');
    assert.equal(params.tools[0].name, 'tool_search', '声明与消息必须同名');
  } finally { await s.close(); }
});

test('tool-result 的 toolName 与 tool-call 一致（CLI 用同一张 map）', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'tool_search', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', name: 'tool_search', content: 'r' },
      ],
    });
    const call = params.messages.find(m => m.role === 'assistant').content.find(p => p.type === 'tool-call');
    const res = params.messages.find(m => m.role === 'tool').content[0];
    assert.equal(res.toolName, call.toolName,
      '调用名与结果名对不上会被上游判为无效的工具结果');
    assert.equal(res.toolName, 'tool_search');
  } finally { await s.close(); }
});

test('普通工具名在 tools 声明与 messages 里都不动', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'r' },
      ],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } }],
    });
    assert.equal(params.tools[0].name, 'get_weather');
    assert.equal(params.messages.find(m => m.role === 'assistant').content.find(p => p.type === 'tool-call').toolName, 'get_weather');
    assert.equal(params.messages.find(m => m.role === 'tool').content[0].toolName, 'get_weather');
  } finally { await s.close(); }
});

test('#47 tool_choice: none（OpenAI 格式）清空 tools 且不下发 tool_choice（防 CC 上游 400）', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'none',
    });
    assert.deepEqual(params.tools, [], 'none 语义为本轮禁用工具，下发空 tools 列表');
    assert.equal(params.tool_choice, undefined, 'CC 只有 auto/any/tool 枚举，不能下发 type=none');
  } finally { await s.close(); }
});

test('#47 tool_choice: { type: "none" }（Anthropic 格式）同样清空 tools 且不下发 tool_choice', async () => {
  const s = await setup();
  try {
    const r = await s.proxy.post('/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'noop', description: 'noop', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'none' },
    }, { 'x-api-key': 'user_test' });
    assert.equal(r.status, 200);
    await r.text();
    const params = s.mock.lastGenerate().body.params;
    assert.deepEqual(params.tools, []);
    assert.equal(params.tool_choice, undefined);
  } finally { await s.close(); }
});

// ── 缓存信息传递（P0）：session / prompt_cache_key / 断点 ──────────────

test('messages：Anthropic tool_result 上的 cache_control 下发到 wire tool-result', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: 'plain string system',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'f', input: {} }] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu1', content: 'result text', cache_control: { type: 'ephemeral' } },
        ] },
      ],
    }, { 'x-api-key': 'user_test' });
    const tool = params.messages.find(m => m.role === 'tool');
    assert.ok(tool, '应产出 tool 消息');
    assert.deepEqual(tool.content[0].cache_control, { type: 'ephemeral' },
      'tool_result 上的 cache_control 不能在转换中丢失，否则最后一个断点消失');
  } finally { await s.close(); }
});

test('messages：metadata.user_id 作为 session 候选（无显式 session header 时）', async () => {
  const s = await setup();
  try {
    const post = async (userId, messages) => {
      const r = await s.proxy.post('/v1/messages', {
        model: 'm', max_tokens: 100, stream: true,
        metadata: { user_id: userId }, messages,
      }, { 'x-api-key': 'user_test' });
      await r.text();
      const g = s.mock.lastGenerate();
      assert.equal(g.body.threadId, g.headers['x-session-id'], 'threadId 与 x-session-id 同值');
      return g.headers['x-session-id'];
    };
    const sid = await post('user_abc12345_session_xyz', [{ role: 'user', content: 'hi' }]);
    assert.match(sid, UUID_RE,
      'metadata.user_id 归一化为会话 UUID（官方 CLI 只发 UUID；整段字符串塞进 header 会被上游当作非 UUID）');
    const sid2 = await post('user_abc12345_session_xyz', [
      { role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' },
    ]);
    assert.equal(sid2, sid, '同一 metadata.user_id 跨轮必须稳定');
    const sid3 = await post('user_abc12345_session_other', [{ role: 'user', content: 'hi' }]);
    assert.notEqual(sid3, sid, '不同 metadata.user_id 必须是不同会话');
  } finally { await s.close(); }
});

test('messages：显式 x-session-id 优先于 metadata.user_id', async () => {
  const s = await setup();
  try {
    const post = async (headers) => {
      const r = await s.proxy.post('/v1/messages', {
        model: 'm', max_tokens: 100, stream: true,
        metadata: { user_id: 'user_abc12345_session_xyz' },
        messages: [{ role: 'user', content: 'hi' }],
      }, { 'x-api-key': 'user_test', ...headers });
      await r.text();
      const g = s.mock.lastGenerate();
      assert.equal(g.body.threadId, g.headers['x-session-id'], 'threadId 与 x-session-id 同值');
      return g.headers['x-session-id'];
    };
    const explicit = await post({ 'x-session-id': 'explicit-session-1234' });
    const fromMetadata = await post({});
    const explicit2 = await post({ 'x-session-id': 'explicit-session-1234' });
    assert.match(explicit, UUID_RE);
    assert.equal(explicit2, explicit, '显式 session header 必须稳定映射到同一 UUID');
    assert.notEqual(fromMetadata, explicit, '显式 session header 优先级高于 metadata.user_id');
  } finally { await s.close(); }
});

test('responses：prompt_cache_key 透传为 session 候选并补 system 末块断点', async () => {
  const s = await setup();
  try {
    const { params, headers } = await wireMessages(s.proxy, s.mock, '/v1/responses', {
      model: 'm', stream: true, prompt_cache_key: 'cache-key-12345',
      instructions: 'sys prompt', input: 'hi',
    });
    assert.match(headers['x-session-id'], UUID_RE, 'responses 的 prompt_cache_key 必须参与 session 选择（归一化为 UUID）');
    assert.equal(s.mock.lastGenerate().body.threadId, headers['x-session-id'], 'threadId 与 x-session-id 同值');
    assert.deepEqual(params.system[0].cache_control, { type: 'ephemeral' },
      '无客户端断点时，prompt_cache_key 应在 system 末块补断点');
    await wireMessages(s.proxy, s.mock, '/v1/responses', {
      model: 'm', stream: true, prompt_cache_key: 'cache-key-99999',
      instructions: 'sys prompt', input: 'hi',
    });
    assert.notEqual(s.mock.lastGenerate().headers['x-session-id'], headers['x-session-id'], '不同 prompt_cache_key 必须是不同会话');
  } finally { await s.close(); }
});

// ── 缓存信息传递（P1）：无 system 占位 / messages 断点兜底 / 占位关闭 ──────────

test('chat：prompt_cache_key 且无 system 时，断点落在空格占位块上', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, prompt_cache_key: 'cache-key-12345',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.deepEqual(params.system, [{ type: 'text', text: ' ', cache_control: { type: 'ephemeral' } }],
      '无 system 时占位块也必须拿到断点，否则只给 prompt_cache_key 的客户端不会建立任何缓存');
  } finally { await s.close(); }
});

test('chat：关闭空格占位后，prompt_cache_key 的断点落到首条 user 文本块', async () => {
  const s = await setup({ env: { CC_EMPTY_SYSTEM_PLACEHOLDER: 'false' } });
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, prompt_cache_key: 'cache-key-12345',
      messages: [{ role: 'user', content: 'hello' }],
    });
    assert.equal(params.system, undefined, '占位关闭时不应凭空生成 system');
    assert.deepEqual(params.messages[0].content[0].cache_control, { type: 'ephemeral' },
      '没有 system 块时，前缀断点应落到首条 user 文本块');
  } finally { await s.close(); }
});

test('chat：无 prompt_cache_key 且无 system 时，占位块也自动带断点', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/chat/completions', {
      model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.deepEqual(params.system, [{ type: 'text', text: ' ', cache_control: { type: 'ephemeral' } }],
      '普通 OpenAI Chat 客户端不传 prompt_cache_key 时也必须能建立前缀缓存');
  } finally { await s.close(); }
});

test('messages：无任何客户端断点时，system 末块补前缀断点', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: 'plain string system',
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': 'user_test' });
    assert.deepEqual(params.system, [
      { type: 'text', text: 'plain string system', cache_control: { type: 'ephemeral' } },
    ], 'messages 无断点时必须兜底补 system 断点，否则 wire 请求完全没有缓存标记');
  } finally { await s.close(); }
});

test('messages：无 system 时，占位块也获得断点', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': 'user_test' });
    assert.deepEqual(params.system, [{ type: 'text', text: ' ', cache_control: { type: 'ephemeral' } }]);
  } finally { await s.close(); }
});

test('messages：客户端已在 tool_result 上打断点时，不再重复给 system 补断点', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: 'plain string system',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'f', input: {} }] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu1', content: 'r', cache_control: { type: 'ephemeral' } },
        ] },
      ],
    }, { 'x-api-key': 'user_test' });
    assert.deepEqual(params.system, [{ type: 'text', text: 'plain string system' }],
      '已有客户端断点时不应额外补断点');
    const tool = params.messages.find(m => m.role === 'tool');
    assert.deepEqual(tool.content[0].cache_control, { type: 'ephemeral' });
  } finally { await s.close(); }
});

test('responses：prompt_cache_key 且无 instructions 时，断点落在空格占位块上', async () => {
  const s = await setup();
  try {
    const { params } = await wireMessages(s.proxy, s.mock, '/v1/responses', {
      model: 'm', stream: true, prompt_cache_key: 'cache-key-12345', input: 'hi',
    });
    assert.deepEqual(params.system, [{ type: 'text', text: ' ', cache_control: { type: 'ephemeral' } }],
      'responses 无 instructions 时也应通过占位块建立前缀断点');
  } finally { await s.close(); }
});

