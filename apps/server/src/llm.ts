/** 大模型接口；测试里换成假实现 */
export interface Llm {
  /** 按 schema 返回 JSON */
  ask<T>(system: string, user: string, schema: object): Promise<T>;
}

const TIMEOUT = 15 * 60_000;
/** 一次回答的上限，正常用不到一半。模型偶尔会停不下来，一直重复同样的话 */
const MAX_TOKENS = 4000;
const ATTEMPTS = 3;
/** 回答没说完或不是完整的 JSON，换个参数重问可能就好 */
class BadAnswer extends Error {}

/** 本机 Ollama。会议内容不离开这台机器 */
export function createOllama(url: string, model: string): Llm {
  const once = async (system: string, user: string, schema: object, attempt: number): Promise<unknown> => {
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
          // 重问时更随机、更不许重复，否则多半还是同样的结果
          options: { num_ctx: 16_384, num_predict: MAX_TOKENS, temperature: 0.2 + 0.2 * attempt, repeat_penalty: 1.1 + 0.05 * attempt },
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
    if (!finished) throw new BadAnswer('模型的回答不完整，请重试');
    try {
      return JSON.parse(content);
    } catch {
      throw new BadAnswer('模型的回答不合格式，请重试');
    }
  };
  return {
    async ask<T>(system: string, user: string, schema: object): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        try {
          return await once(system, user, schema, attempt) as T;
        } catch (error) {
          if ((error as Error).name === 'TimeoutError') throw new Error('本机模型太忙，15 分钟没有答完，请稍后重试', { cause: error });
          if (!(error instanceof BadAnswer) || attempt + 1 >= ATTEMPTS) throw error;
        }
      }
    },
  };
}
