/** 大模型接口；测试里换成假实现 */
export interface Llm {
  /** 按 schema 返回 JSON */
  ask<T>(system: string, user: string, schema: object): Promise<T>;
}

const TIMEOUT = 15 * 60_000;

/** 本机 Ollama。会议内容不离开这台机器 */
export function createOllama(url: string, model: string): Llm {
  return {
    async ask<T>(system: string, user: string, schema: object): Promise<T> {
      let response: Response;
      try {
        response = await fetch(`${url}/api/chat`, {
          method: 'POST',
          signal: AbortSignal.timeout(TIMEOUT),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model, format: schema, think: false,
            // 流式接收：长内容要算好几分钟，一次性返回会触发连接超时
            stream: true,
            // 用完尽快让出内存
            keep_alive: '2m',
            options: { num_ctx: 16_384, temperature: 0.2 },
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          }),
        });
      } catch (error) {
        throw new Error('连不上本机的 Ollama，请确认它在运行', { cause: error });
      }
      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => '');
        throw new Error(response.status === 404 ? `Ollama 里没有模型 ${model}` : `Ollama 出错（${response.status}）${detail.slice(0, 200)}`);
      }
      let [buffer, content, finished] = ['', '', false];
      const decoder = new TextDecoder();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines.filter(Boolean)) {
          const part = JSON.parse(line) as { message?: { content?: string }; done?: boolean; done_reason?: string; error?: string };
          if (part.error) throw new Error(`Ollama 出错：${part.error}`);
          content += part.message?.content ?? '';
          if (part.done) finished = part.done_reason !== 'length';
        }
      }
      if (!finished) throw new Error('模型的回答不完整，请重试');
      return JSON.parse(content) as T;
    },
  };
}
