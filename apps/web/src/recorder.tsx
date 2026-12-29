/** 录制组件打开的合成页面。它靠控制台里的 START_RECORDING / END_RECORDING 判断何时开始和结束。 */
import { RoomAudioRenderer, RoomContext } from '@livekit/components-react';
import { Room, RoomEvent } from 'livekit-client';
import { createRoot } from 'react-dom/client';
import { MeetingContext, type MeetingContextValue } from './room/context.ts';
import { Stage } from './room/Stage.tsx';
import './style.css';

const params = new URLSearchParams(location.search);
const room = new Room({ adaptiveStream: { pixelDensity: 1 } });
const context: MeetingContextValue = { state: null, hands: new Set(), reactions: new Map(), send: async () => false };

room.once(RoomEvent.Disconnected, () => console.log('END_RECORDING'));
await room.connect(params.get('url')!, params.get('token')!);
createRoot(document.getElementById('root')!).render(
  <RoomContext.Provider value={room}>
    <MeetingContext.Provider value={context}>
      <RoomAudioRenderer />
      <div className="room recorder"><div className="room-body"><Stage view="gallery" recorder /></div></div>
    </MeetingContext.Provider>
  </RoomContext.Provider>,
);
// 等画面出来再开始，避免开头一段空白；没人开摄像头也最多等 3 秒
const began = Date.now();
const timer = setInterval(() => {
  const ready = [...document.querySelectorAll('video')].some((v) => v.videoWidth > 0);
  if (!ready && Date.now() - began < 3000) return;
  clearInterval(timer);
  console.log('START_RECORDING');
}, 100);
