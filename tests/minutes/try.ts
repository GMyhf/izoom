// 用真实的本地模型写一份示例纪要，人工看质量。在 Studio 上运行：node tests/minutes/try.ts [模型]
import { createOllama } from '../../apps/server/src/llm.ts';
import { draftMinutes, toMarkdown, type LineRow } from '../../apps/server/src/minutes.ts';

const script = `王老师：我们开始吧，今天主要三件事，期末考试安排、助教分工，还有平台升级。
小明：期末考试我查过教室了，一教401和402在1月8号下午2点到4点都空着，两个教室一共能坐160人。
王老师：选课的是152人，够了。那就定1月8号下午2点，一教401和402。
小红：监考需要几个人？
王老师：每个教室两个，一共四个。小明小红你们各负责一个教室，再各找一个人。
小明：好，我负责401。
小红：那我402，名单我这周五之前发给您。
王老师：试卷我来出，下周三之前给小明打印。
小明：打印要提前两天跟文印室说，我下周一去约。
王老师：第二件，作业批改。第八次作业现在改到哪了？
小红：改了一半，剩下的我周四能改完。有七份疑似雷同，要不要处理？
王老师：先不要扣分，把那七份发给我，我看过再决定。
小明：平台升级的事，OpenJudge的新版本下周二晚上10点到12点停机，会影响第九次作业提交。
王老师：那第九次作业截止时间往后推一天，推到下周四晚上。小明发个通知。
小明：好的，今天就发。
小红：还有同学问能不能带纸质资料进考场。
王老师：可以带一张A4纸，双面手写，不能打印。这个也写进通知里。
王老师：没别的事就散会。`;
const lines = script.split('\n').map((l, i): LineRow => {
  const [name, text] = l.split('：', 2);
  return { id: i, identity: name, name, text: l.slice(name.length + 1) || text, started_at: Date.now() };
});
const began = Date.now();
const draft = await draftMinutes(createOllama('http://127.0.0.1:11434', process.argv[2] ?? 'deepseek-r1:14b'), lines, { title: '助教例会', glossary: 'OpenJudge' });
console.log(toMarkdown(draft, { title: '助教例会', startedAt: Date.now(), speakers: ['王老师', '小明', '小红'] }));
console.log(`用时 ${((Date.now() - began) / 1000).toFixed(0)} 秒`);
