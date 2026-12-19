/**
 * POST /v1/messages（Anthropic Messages 兼容）。
 */
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { buildCcRequest } from './envelope.mjs';
import { forwardToCC } from './upstream.mjs';
import { ensureInitialized } from './keystore.mjs';
import { log } from './logger.mjs';
import { mapCcError, mapCcEventError } from './errors.mjs';
import { convertAnthropicToOpenAI, createAnthropicSseTranslator, mapAnthropicStopReason, sendAnthropicError } from './translate-anthropic.mjs';
import { executeWebSearch, decodeWebSearchResultBlocks } from './web-search.mjs';
import { readBody, waitDrain, createIdleWatchdog, sendJSON, getApiKey } from './http.mjs';
import { STREAM_IDLE_TIMEOUT_MS, NONSTREAM_IDLE_TIMEOUT_MS, WEB_SEARCH_TIMEOUT_MS } from './runtime.mjs';
import { resetConsecutiveTimeouts, incConsecutiveTimeouts, getConsecutiveTimeouts, TIMEOUT_REDUCE_CONTEXT_THRESHOLD } from './state.mjs';
import { normalizeUsage, anthropicInputTokens, mapFinishReason, incompleteUpstreamDetail, incompleteUpstreamError } from './translate-common.mjs';
import { fakeThinkingSignature } from './translate-anthropic.mjs';
import { tryParseJSON, summarizeUpstreamError } from './util.mjs';


export async function handleMessages(req, res) {
  let anthropicReq;
  try {
    anthropicReq = await readBody(req);
    req._ccpParsedBody = { model: anthropicReq.model, stream: anthropicReq.stream === true };
  } catch (e) {
    if (e.statusCode === 413) {
      sendAnthropicError(res, 413, 'invalid_request_error', e.message);
      return;
    }
    sendAnthropicError(res, 400, 'invalid_request_error', 'Invalid JSON body');
    return;
  }

  const apiKey = getApiKey(req.headers);
  if (!apiKey) {
    sendJSON(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'Missing API key. Send in Authorization: Bearer <key> or x-api-key header' } });
    return;
  }

  const stream = anthropicReq.stream === true;
  const model = anthropicReq.model || 'claude-sonnet-4-6';

  // Convert Anthropic → OpenAI → CC
  let openaiReq = convertAnthropicToOpenAI(anthropicReq);
  let ccBody = buildCcRequest(openaiReq); // 搜索循环每轮追加历史后重建

  const abortController = new AbortController();
  let aborted = false;
  // 提前初始化，断连回调/超时 catch 安全引用（避免块级作用域 ReferenceError）
  const startTime = Date.now();
  let messageId = '';
  let reader = null;
  let bytesReceived = 0; let lastCcEvent = ''; let fullText = '';

  try {
    // 首次初始化（fingerprint + lifecycle）
    await ensureInitialized(apiKey, abortController.signal);
    const ccResponse = await forwardToCC(ccBody, apiKey, req.headers, abortController.signal);

    if (!ccResponse.ok) {
      const errorText = await ccResponse.text().catch(() => '');
      const mapped = mapCcError(ccResponse.status, errorText);
      log('error', 'CC API error (Anthropic)', {
        status: ccResponse.status, code: mapped.code,
        ...(mapped.minVersion ? { minVersion: mapped.minVersion } : {}),
        ...(mapped.docs ? { docs: mapped.docs } : {}),
        body: summarizeUpstreamError(errorText),
      });
      const extra = mapped.code === 'upgrade_required'
        ? { code: mapped.code, ...(mapped.minVersion ? { minVersion: mapped.minVersion } : {}), ...(mapped.docs ? { docs: mapped.docs } : {}) }
        : null;
      sendAnthropicError(res, mapped.status, mapped.body.error.type, mapped.body.error.message, mapped.body.retry_after, extra);
      return;
    }

    // 下游断连检测：打断 CC 上游 + 记录日志
    res.on('close', () => {
      if (res.writableEnded) return; // Normal completion, not a disconnect
      aborted = true;
      if (!abortController.signal.aborted) {
        // 断连前抢发 usage=0 终止事件，避免下游自行估算 token
        try {
          res.write(`event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 0, input_tokens: 0, cache_read_input_tokens: 0 },
          })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        } catch {}
        try { abortController.abort(); } catch {}
      }
      log('warn', 'Client disconnected', {
        path: '/v1/messages',
        model,
        messageId,
        streaming: stream,
        elapsedMs: Date.now() - startTime,
      });
    });

    if (stream) {
      // ── 流式 Anthropic SSE ──
      // 行为与 /v1/chat/completions 对齐：首个上游事件（thinking/text/tool_use）到达即
      // 发 header——之前扣到 text_delta 才发，推理模型 thinking 阶段客户端收不到任何
      // 字节，触发下游 60s 首字节超时（context canceled）。message_start 仍缓冲：
      // 完全无输出时还能回 JSON 429/502 让 SDK 自动重试（同 chat 端点）。
      let started = false;
      const buf = [];
      const SSE_HEADERS = {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      };
      const flushBuf = async () => {
        if (!started) {
          res.writeHead(200, SSE_HEADERS);
          started = true;
        }
        for (const ev of buf) { try { res.write(ev); } catch {} }
        buf.length = 0;
        await waitDrain(res);
      };

      // 心跳：等价于 chat 端点的 ': keepalive'——chat 在每轮读到静默事件时发注释行，
      // Anthropic 翻译器会吞掉 signal 事件，这里改用空闲计时发 ping（Anthropic 标准
      // 事件，官方 SDK 会忽略），覆盖上游排队/长 thinking 的静默窗口
      let lastSentAt = Date.now();
      const heartbeat = setInterval(() => {
        // 不向已积压的下游继续塞数据：定时器回调是同步的，无法 await waitDrain，
        // 因此用 writableNeedDrain 直接跳过本轮心跳（背压场景下少发一个 ping 无副作用）
        if (started && !aborted && !res.writableEnded && !res.writableNeedDrain && Date.now() - lastSentAt > 15000) {
          try { res.write('event: ping\ndata: {"type":"ping"}\n\n'); lastSentAt = Date.now(); } catch {}
        }
      }, 5000);

      let ctx;
      try {
        messageId = 'msg_' + randomUUID().slice(0, 12);
        ctx = {
          bytesReceived: 0, lastCcEvent: '', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, upstreamError: null,
          // 搜索循环状态：serverTools 来自 convertAnthropicToOpenAI；pendingSearches 由翻译器登记
          serverTools: openaiReq._serverTools || null,
          pendingSearches: null, usageCarry: null, searchCount: 0, nextBlockIndex: 0,
          suppressMessageStart: false, thinkingAll: '', roundText: '',
        };
        const emit = async (ev) => {
          if (started) {
            try { res.write(ev); } catch {}
            lastSentAt = Date.now();
            await waitDrain(res);
          } else {
            buf.push(ev);
          }
        };

        // ── 服务端工具（web_search）由本 proxy 代执行 ──
        // 模型发 tool call → 调 CC 的 /v1/web-search → 结果以 web_search_tool_result 块下发
        // → 以 tool_calls + tool 消息追加历史、重建 ccBody 重发上游 → 模型续写。每轮一个翻译器实例，
        // 块索引 / usage 通过 ctx 接续。轮数上限 = 各工具 max_uses 之和 + 1（末轮收尾），再硬性封顶。
        // 轮数上限 = 各工具 max_uses 之和（硬性封顶 10；模型可能一轮并行调多次，一轮就吃掉多个额度）。
        // 额度用完后：给模型一轮 max_uses_exceeded 的错误结果，并把该工具移出定义让它物理上不能再调
        //（CC 的 tool_choice 只有 auto/any/tool，没有 none——真机 400 验证过）；它若还连续再调，
        // 不再上游，本地补错误块 + 终结事件，保证流一定有 message_stop。
        const maxSearchRounds = ctx.serverTools
          ? Math.min(10, Object.values(ctx.serverTools).reduce((s, t) => s + t.maxUses, 0))
          : 0;
        let roundResponse = ccResponse;
        let exhaustedRounds = 0; // 连续"全部 max_uses_exceeded"的轮数
        // 本地终结：不再上游，用累计 usage 发 message_delta + message_stop
        const finalizeLocally = async (why) => {
          const c = ctx.usageCarry || { input: 0, output: 0, cached: 0, cacheWrite: 0 };
          const usage = { output_tokens: c.output, input_tokens: c.input, cache_read_input_tokens: c.cached, cache_creation_input_tokens: c.cacheWrite };
          if (ctx.searchCount) usage.server_tool_use = { web_search_requests: ctx.searchCount };
          await emit(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage })}\n\n`);
          await emit(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          log('warn', 'Web search loop finalized locally', { why, id: messageId });
        };
        for (let round = 0; ; round++) {
          ctx.pendingSearches = null;
          ctx.roundText = '';
          ctx.thinkingAll = '';
          ctx.suppressMessageStart = round > 0;
          const generator = createAnthropicSseTranslator(roundResponse, model, messageId, ctx);
          for await (const event of generator) {
            if (aborted) break;
            if (!started && !event.startsWith('event: message_start')) {
              await flushBuf();
            }
            await emit(event);
          }
          if (aborted || !ctx.pendingSearches || !ctx.pendingSearches.length) break;

          if (round > maxSearchRounds) {
            // 失控保护：轮数封顶。补错误结果块并本地收尾。
            for (const p of ctx.pendingSearches) {
              const idx = ctx.nextBlockIndex++;
              await emit(
                `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'web_search_tool_result', tool_use_id: p.id, content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } } })}\n\n`
                + `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`,
              );
            }
            await finalizeLocally(`round cap ${maxSearchRounds} exceeded`);
            break;
          }

          const assistantToolCalls = [];
          const toolMessages = [];
          for (const p of ctx.pendingSearches) {
            const tool = ctx.serverTools[p.name];
            let result;
            if (tool.used >= tool.maxUses) {
              result = { errorCode: 'max_uses_exceeded' };
            } else {
              tool.used++;
              ctx.searchCount++;
              result = await executeWebSearch(p.input?.query, apiKey, req.headers, abortController.signal, {
                allowedDomains: tool.allowedDomains,
                blockedDomains: tool.blockedDomains,
              });
            }
            const content = result.errorCode
              ? { type: 'web_search_tool_result_error', error_code: result.errorCode }
              : result.blocks;
            const idx = ctx.nextBlockIndex++;
            await emit(
              `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'web_search_tool_result', tool_use_id: p.id, content } })}\n\n`
              + `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`,
            );
            assistantToolCalls.push({ id: p.upstreamToolCallId, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.input || {}) } });
            toolMessages.push({
              role: 'tool', tool_call_id: p.upstreamToolCallId, name: p.name,
              content: result.errorCode ? `Search failed: ${result.errorCode}` : result.textForModel,
            });
          }
          if (aborted) break;

          // 模型拿到 max_uses_exceeded 还连续再调 → 不再上游，本地收尾
          const allExhausted = toolMessages.length > 0 && toolMessages.every(m => m.content.startsWith('Search failed: max_uses_exceeded'));
          exhaustedRounds = allExhausted ? exhaustedRounds + 1 : 0;
          if (exhaustedRounds >= 2) { await finalizeLocally('model kept calling after max_uses_exceeded'); break; }

          // 追加历史：assistant{本轮已发文本 + tool_calls (+ reasoning：CC 在 thinking 模式下校验它随历史带回)} → tool 结果
          const assistantMsg = { role: 'assistant', content: ctx.roundText || null, tool_calls: assistantToolCalls };
          if (ctx.thinkingAll) assistantMsg.reasoning_content = ctx.thinkingAll;
          openaiReq.messages.push(assistantMsg, ...toolMessages);
          // 额度用完的服务端工具移出定义：模型物理上不能再调，客户端工具不受影响
          const exhausted = new Set(Object.keys(ctx.serverTools).filter(n => ctx.serverTools[n].used >= ctx.serverTools[n].maxUses));
          if (exhausted.size && Array.isArray(openaiReq.tools)) {
            openaiReq.tools = openaiReq.tools.filter(t => !exhausted.has(t.function?.name));
            const tc = openaiReq.tool_choice;
            if (tc === 'required' || (tc && typeof tc === 'object' && exhausted.has(tc.function?.name))) openaiReq.tool_choice = 'auto';
            if (!openaiReq.tools.length) { delete openaiReq.tools; delete openaiReq.tool_choice; }
          }
          ccBody = buildCcRequest(openaiReq);
          log('info', 'Web search round', { round: round + 1, searches: assistantToolCalls.length, removedTools: [...exhausted], id: messageId });

          roundResponse = await forwardToCC(ccBody, apiKey, req.headers, abortController.signal);
          if (!roundResponse.ok) {
            const errorText = await roundResponse.text().catch(() => '');
            const mapped = mapCcError(roundResponse.status, errorText);
            log('error', 'CC API error (web search round)', { status: roundResponse.status, code: mapped.code, body: summarizeUpstreamError(errorText) });
            ctx.upstreamError = mapped;
            await emit(`event: error\ndata: ${JSON.stringify({ type: 'error', error: mapped.body.error })}\n\n`);
            break;
          }
        }

        if (!aborted) {
          resetConsecutiveTimeouts();
          res._ccpUsage = { inputTokens: ctx.inputTokens || 0, outputTokens: ctx.outputTokens || 0, cachedTokens: ctx.cachedInputTokens || 0 };
          if (ctx.upstreamError) {
            if (!started) {
              sendAnthropicError(
                res,
                ctx.upstreamError.status,
                ctx.upstreamError.body.error.type,
                ctx.upstreamError.body.error.message,
              );
            }
            // started 时 error 事件已在循环中经 SSE 下发，按规范 error 事件即终结
          } else if (ctx.outputTokens === 0) {
            try { abortController.abort(); } catch {}
            if (!started) {
              sendAnthropicError(res, 429, 'rate_limit_error', 'Empty response from upstream (zero output tokens)', 10);
              return;
            }
            await flushBuf();
          } else {
            await flushBuf();
          }
        }
      } catch (e) {
        if (aborted) {
          // 客户端已断连，只清理（close handler 已调用 abortController.abort()）
        } else if (e.message === 'STREAM_IDLE_TIMEOUT') {
          log('warn', 'Stream idle timeout', {
            path: '/v1/messages',
            model,
            streaming: true,
            timeoutMs: STREAM_IDLE_TIMEOUT_MS,
            elapsedMs: Date.now() - startTime,
            id: messageId,
            bytesReceived: ctx.bytesReceived,
            lastCcEvent: ctx.lastCcEvent || '(none)',
            inputTokens: ctx.inputTokens,
            outputTokens: ctx.outputTokens,
            cachedInputTokens: ctx.cachedInputTokens,
          });
          try { abortController.abort(); } catch {} // 打断 CC 上游
          if (!started) {
            incConsecutiveTimeouts();
            const timeoutMsg = getConsecutiveTimeouts() >= TIMEOUT_REDUCE_CONTEXT_THRESHOLD
              ? 'Response timeout - try reducing context length (summarize earlier messages)'
              : 'Response timeout - request timed out';
            sendAnthropicError(res, 429, 'rate_limit_error', timeoutMsg);
            return;
          }
          if (!res.writableEnded) {
            incConsecutiveTimeouts();
            const timeoutMsg = getConsecutiveTimeouts() >= TIMEOUT_REDUCE_CONTEXT_THRESHOLD
              ? 'Response timeout - try reducing context length (summarize earlier messages)'
              : 'Response timeout - request timed out';
            // end() 而不是 destroy()：理由见 handleChatCompletions 流式超时分支
            try { res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: timeoutMsg }, retry_after: 5 })}\n\n`); } catch {}
          }
        } else {
          log('error', 'Anthropic stream error', { message: e.message });
          try { abortController.abort(); } catch {} // 打断 CC 上游
          if (!started) {
            sendAnthropicError(res, 502, 'proxy_error', `Upstream error: ${e.message}`, 10);
            return;
          }
          if (!res.writableEnded) {
            try {
              res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'internal_error', message: e.message } })}\n\n`);
            } catch {}
          }
        }
      } finally {
        clearInterval(heartbeat);
      }

      if (!res.writableEnded) res.end();
    } else {
      // ── 非流式 Anthropic JSON ──
      // 与流式路径同一套搜索循环：模型调 web_search → 本 proxy 执行 → 以 tool_calls + tool 消息
      // 追加历史重发上游 → 模型续写。各轮的 thinking / text / server_tool_use / web_search_tool_result
      // 块按先后顺序拼进同一条 message，usage 跨轮累加，和 Anthropic 非流式响应的形状一致。
      // 之前非流式把服务端工具剥掉：模型不知道能搜，响应里自然没有 web_search_tool_result——
      // Claude Code 只走流式所以没暴露，dsh 这类硬编码非流式的客户端一用就撞上。
      messageId = 'msg_' + randomUUID().slice(0, 12);
      const serverTools = openaiReq._serverTools || null;
      const maxSearchRounds = serverTools
        ? Math.min(10, Object.values(serverTools).reduce((s, t) => s + t.maxUses, 0))
        : 0;
      const content = [];
      const agg = { input: 0, output: 0, cached: 0, cacheWrite: 0 };
      let searchCount = 0;
      let exhaustedRounds = 0; // 连续"全部 max_uses_exceeded"的轮数
      let finishReason = 'stop';
      let roundResponse = ccResponse;

      // 读完一轮 CC NDJSON。超时 / 读错误直接抛给外层 catch，外层日志用的 fullText、
      // lastCcEvent、bytesReceived、reader 在这里持续更新。
      const readRound = async (resp) => {
        const round = { text: '', thinking: '', toolCalls: null, finishReason: 'stop', sawFinish: false, usage: null, upstreamError: null };
        reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        const processLines = () => {
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed === '[DONE]') continue;
            try {
              const event = JSON.parse(trimmed);
              switch (event.type) {
                case 'text-delta': lastCcEvent = event.type; round.text += event.text || ''; fullText += event.text || ''; break;
                case 'reasoning-delta': lastCcEvent = event.type; round.thinking += event.text || ''; break;
                case 'tool-call':
                  lastCcEvent = event.type;
                  (round.toolCalls = round.toolCalls || []).push({
                    id: event.toolCallId || ('call_' + randomUUID().slice(0, 8)),
                    type: 'function',
                    function: {
                      name: event.toolName || '',
                      arguments: typeof event.input === 'string' ? event.input : JSON.stringify(event.input || {}),
                    },
                  });
                  break;
                case 'finish-step':
                case 'finish':
                  lastCcEvent = event.type;
                  round.sawFinish = true;
                  round.finishReason = mapFinishReason(event.finishReason || 'stop');
                  if (event.totalUsage || event.usage) round.usage = event.totalUsage || event.usage;
                  break;
                case 'error':
                  lastCcEvent = event.type;
                  round.upstreamError = mapCcEventError(event);
                  log('warn', 'CC error (Anthropic non-stream)', {
                    message: event.error?.message || event.message,
                    upstreamStatus: round.upstreamError.reportedStatus,
                    upstreamRetryable: event.error?.isRetryable,
                    code: round.upstreamError.code,
                    mappedTo: round.upstreamError.status,
                  });
                  break;
                // 无内容的事件：与流式翻译器的静默列表保持一致。
                // text-start / start / start-step / reasoning-start 原先只在流式路径被识别，
                // 非流式路径会掉进 default 打成 'Unknown CC event type' —— 上游每个响应都会发，
                // 于是线上刷屏。它们本身不携带内容（内容在 text-delta），纯粹是噪音。
                case 'text-start': case 'text-end': case 'start': case 'start-step':
                case 'reasoning-start': case 'reasoning-end':
                case 'provider-metadata': case 'cache-write-tokens': case 'tool-input-start': case 'tool-input-delta': case 'tool-input-end':
                case 'tool-error':
                  // Silent - no user-visible content
                  break;
                default:
                  log('warn', 'Unknown CC event type', { type: event.type });
                  break;
              }
            } catch {}
          }
        };

        const idle = createIdleWatchdog(NONSTREAM_IDLE_TIMEOUT_MS);
        try {
          while (true) {
            const result = await Promise.race([reader.read(), idle.arm()]);
            const { done, value } = result;
            if (done) break;
            bytesReceived += value.length;
            const chunkText = decoder.decode(value, { stream: true });
            buf += chunkText;
            // 无换行则不可能产生完整行，跳过全量 split
            if (chunkText.indexOf('\n') !== -1) processLines();
          }
        } finally {
          idle.dispose();
        }
        processLines();
        return round;
      };

      for (let round = 0; ; round++) {
        const r = await readRound(roundResponse);

        if (r.upstreamError) {
          sendAnthropicError(res, r.upstreamError.status, r.upstreamError.body.error.type, r.upstreamError.body.error.message);
          return;
        }

        // 上游没有正常走完 finish —— 对齐 CLI 按可重试 502 处理，不谎报成功
        {
          const incomplete = incompleteUpstreamDetail(r.sawFinish, r.finishReason);
          if (incomplete) {
            log('warn', 'Upstream stream incomplete', { path: '/v1/messages', reason: incomplete });
            const err = incompleteUpstreamError(incomplete);
            try { if (!abortController.signal.aborted) abortController.abort(); } catch {}
            sendAnthropicError(res, err.status, err.body.error.type, err.body.error.message, err.retry_after);
            return;
          }
        }

        // usage 跨轮累加。input_tokens 只计非缓存部分（Anthropic 语义）；CC 未回报 usage 时按
        // 内容长度估算输出 token，避免客户端展示/记账为 0
        const u = r.usage || {};
        normalizeUsage(u);
        const estOut = Math.max(1,
          Math.ceil((r.text.length + r.thinking.length) / 4) + (r.toolCalls ? r.toolCalls.length * 20 : 0));
        agg.input += anthropicInputTokens(u);
        agg.output += u.outputTokens || estOut;
        agg.cached += u.cachedInputTokens ?? 0;
        agg.cacheWrite += u.inputTokenDetails?.cacheWriteTokens ?? 0;
        finishReason = r.finishReason;

        if (r.thinking) content.push({ type: 'thinking', thinking: r.thinking, signature: fakeThinkingSignature(r.thinking) });
        if (r.text) content.push({ type: 'text', text: r.text });
        // 服务端工具（web_search）不当客户端 tool_use 下发——客户端没有它的处理器——改成
        // server_tool_use 块并登记待执行；其余照常 tool_use。
        const pending = [];
        for (const tc of r.toolCalls || []) {
          let input = {};
          try { input = JSON.parse(tc.function.arguments); } catch { input = {}; }
          if (serverTools && serverTools[tc.function.name]) {
            const srvId = 'srvtoolu_' + randomUUID().slice(0, 12);
            content.push({ type: 'server_tool_use', id: srvId, name: tc.function.name, input });
            pending.push({ id: srvId, name: tc.function.name, input, upstreamToolCallId: tc.id });
          } else {
            content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
          }
        }
        if (!pending.length) break;

        if (round > maxSearchRounds) {
          // 失控保护：轮数封顶。补错误结果块并本地收尾，保证每个调用块都有配对结果。
          for (const p of pending) {
            content.push({ type: 'web_search_tool_result', tool_use_id: p.id, content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } });
          }
          finishReason = 'stop';
          log('warn', 'Web search loop finalized locally', { why: `round cap ${maxSearchRounds} exceeded`, id: messageId, streaming: false });
          break;
        }

        const assistantToolCalls = [];
        const toolMessages = [];
        for (const p of pending) {
          const tool = serverTools[p.name];
          let result;
          if (tool.used >= tool.maxUses) {
            result = { errorCode: 'max_uses_exceeded' };
          } else {
            tool.used++;
            searchCount++;
            result = await executeWebSearch(p.input?.query, apiKey, req.headers, abortController.signal, {
              allowedDomains: tool.allowedDomains,
              blockedDomains: tool.blockedDomains,
            });
          }
          content.push({
            type: 'web_search_tool_result', tool_use_id: p.id,
            content: result.errorCode ? { type: 'web_search_tool_result_error', error_code: result.errorCode } : result.blocks,
          });
          assistantToolCalls.push({ id: p.upstreamToolCallId, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.input || {}) } });
          toolMessages.push({
            role: 'tool', tool_call_id: p.upstreamToolCallId, name: p.name,
            content: result.errorCode ? `Search failed: ${result.errorCode}` : result.textForModel,
          });
        }
        if (aborted) return;

        // 模型拿到 max_uses_exceeded 还连续再调 → 不再上游，本地收尾
        const allExhausted = toolMessages.every(m => m.content.startsWith('Search failed: max_uses_exceeded'));
        exhaustedRounds = allExhausted ? exhaustedRounds + 1 : 0;
        if (exhaustedRounds >= 2) {
          finishReason = 'stop';
          log('warn', 'Web search loop finalized locally', { why: 'model kept calling after max_uses_exceeded', id: messageId, streaming: false });
          break;
        }

        // 追加历史：assistant{本轮文本 + tool_calls (+ reasoning：CC 在 thinking 模式下校验它随历史带回)} → tool 结果
        const assistantMsg = { role: 'assistant', content: r.text || null, tool_calls: assistantToolCalls };
        if (r.thinking) assistantMsg.reasoning_content = r.thinking;
        openaiReq.messages.push(assistantMsg, ...toolMessages);
        // 额度用完的服务端工具移出定义：模型物理上不能再调，客户端工具不受影响
        const exhausted = new Set(Object.keys(serverTools).filter(n => serverTools[n].used >= serverTools[n].maxUses));
        if (exhausted.size && Array.isArray(openaiReq.tools)) {
          openaiReq.tools = openaiReq.tools.filter(t => !exhausted.has(t.function?.name));
          const tc = openaiReq.tool_choice;
          if (tc === 'required' || (tc && typeof tc === 'object' && exhausted.has(tc.function?.name))) openaiReq.tool_choice = 'auto';
          if (!openaiReq.tools.length) { delete openaiReq.tools; delete openaiReq.tool_choice; }
        }
        ccBody = buildCcRequest(openaiReq);
        log('info', 'Web search round', { round: round + 1, searches: assistantToolCalls.length, removedTools: [...exhausted], id: messageId, streaming: false });

        roundResponse = await forwardToCC(ccBody, apiKey, req.headers, abortController.signal);
        if (!roundResponse.ok) {
          const errorText = await roundResponse.text().catch(() => '');
          const mapped = mapCcError(roundResponse.status, errorText);
          log('error', 'CC API error (web search round)', { status: roundResponse.status, code: mapped.code, body: summarizeUpstreamError(errorText) });
          sendAnthropicError(res, mapped.status, mapped.body.error.type, mapped.body.error.message);
          return;
        }
      }

      // 零输出判定按实际内容：上游偶发不回 totalUsage 时，按 usage 判会把有完整文本的响应误杀成 429
      if (!content.length) {
        try { if (!abortController.signal.aborted) abortController.abort(); } catch {}
        sendAnthropicError(res, 429, 'rate_limit_error', 'Empty response from upstream (zero output tokens)', 10);
        return;
      }

      resetConsecutiveTimeouts();
      const usage = {
        input_tokens: agg.input,
        output_tokens: agg.output,
        cache_creation_input_tokens: agg.cacheWrite,
        cache_read_input_tokens: agg.cached,
      };
      if (searchCount) usage.server_tool_use = { web_search_requests: searchCount };
      sendJSON(res, 200, {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: mapAnthropicStopReason(finishReason || 'stop'),
        stop_sequence: null,
        usage,
      });
      res._ccpUsage = { inputTokens: usage.input_tokens || 0, outputTokens: usage.output_tokens || 0, cachedTokens: usage.cache_read_input_tokens || 0 };
    }
  } catch (e) {
    if (abortController.signal.aborted) {
      log('warn', 'Request cancelled (client disconnected before CC response)', {
        path: '/v1/messages',
        model,
        messageId,
      });
    } else if (e.message === 'STREAM_IDLE_TIMEOUT') {
      log('warn', 'Stream idle timeout', {
        path: '/v1/messages',
        model,
        streaming: false,
        timeoutMs: NONSTREAM_IDLE_TIMEOUT_MS,
        elapsedMs: Date.now() - startTime,
        id: messageId,
        bytesReceived,
        lastCcEvent: lastCcEvent || '(none)',
        partialLen: fullText ? fullText.length : 0,
      });
      try { reader?.cancel().catch(() => {}); } catch {}
      try { abortController.abort(); } catch {} // 打断 CC 上游
      incConsecutiveTimeouts();
      const timeoutMsg = getConsecutiveTimeouts() >= TIMEOUT_REDUCE_CONTEXT_THRESHOLD
        ? 'Response timeout - try reducing context length (summarize earlier messages)'
        : 'Response timeout - request timed out';
      res.setHeader('Retry-After', '5');
      sendAnthropicError(res, 429, 'rate_limit_error', timeoutMsg);
    } else {
      log('error', 'Upstream error', { message: e.message });
      try { abortController.abort(); } catch {} // 打断 CC 上游
      sendAnthropicError(res, 502, 'proxy_error', `Upstream error: ${e.message}`, 10);
    }
  }
}
