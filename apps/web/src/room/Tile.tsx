import { isTrackReference, useIsSpeaking, useParticipantInfo, VideoTrack, type TrackReferenceOrPlaceholder } from '@livekit/components-react';
import { ConnectionQuality, ParticipantEvent, RemoteTrackPublication, Track, VideoQuality, type Participant } from 'livekit-client';
import { memo, useEffect, useRef, useState } from 'react';
import { useMeeting } from './context.ts';
import { InkLayer } from './InkLayer.tsx';
import { FullscreenIcon, MicOffIcon, PinIcon } from '../icons.tsx';

const COLORS = ['#39615a', '#5a4a78', '#7a4b3a', '#3d5a80', '#6b5b2e', '#7a3f5c'];

const colorOf = (id: string) => COLORS[[...id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % COLORS.length];

/** 中文名取末两字，其他取首字母 */
export function initials(name: string): string {
  if (/\p{Script=Han}/u.test(name)) return name.slice(-2);
  return name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() || '?';
}

function useParticipantState(participant: Participant) {
  const [, render] = useState(0);
  useEffect(() => {
    const update = () => render((n) => n + 1);
    const events = [
      ParticipantEvent.TrackMuted, ParticipantEvent.TrackUnmuted, ParticipantEvent.TrackPublished, ParticipantEvent.TrackUnpublished,
      ParticipantEvent.LocalTrackPublished, ParticipantEvent.LocalTrackUnpublished, ParticipantEvent.ConnectionQualityChanged,
    ] as const;
    for (const event of events) participant.on(event, update);
    return () => { for (const event of events) participant.off(event, update); };
  }, [participant]);
  return { micOn: participant.isMicrophoneEnabled, weak: participant.connectionQuality === ConnectionQuality.Poor || participant.connectionQuality === ConnectionQuality.Lost };
}

/** crowded：同一页格子很多，摄像头只收最低一档 */
interface Props { trackRef: TrackReferenceOrPlaceholder; focused: boolean; crowded: boolean; pinned: boolean; onPin: () => void }

export const Tile = memo(function Tile({ trackRef, focused, crowded, pinned, onPin }: Props) {
  const { participant, source } = trackRef;
  const { name = '' } = useParticipantInfo({ participant });
  const speaking = useIsSpeaking(participant);
  const { micOn, weak } = useParticipantState(participant);
  const screen = source === Track.Source.ScreenShare;
  const { hands, reactions, saving } = useMeeting();
  const reaction = screen ? undefined : reactions.get(participant.identity);
  const element = useRef<HTMLDivElement>(null);
  const showVideo = isTrackReference(trackRef) && !trackRef.publication.isMuted;
  const mirror = !screen && participant.isLocal;
  const publication = trackRef.publication;
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () => setFullscreen(!!element.current && document.fullscreenElement === element.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);
  const quality = crowded && !fullscreen ? VideoQuality.LOW : saving ? VideoQuality.MEDIUM : VideoQuality.HIGH;
  // 这是上限，实际收哪一档还看格子大小；共享的屏幕保持清晰
  useEffect(() => {
    if (!screen && publication instanceof RemoteTrackPublication) publication.setVideoQuality(quality);
  }, [publication, screen, quality]);
  const label = screen ? `${name}的屏幕` : participant.isLocal ? `${name}（我）` : name;

  return (
    <div ref={element} className={`tile${speaking && !screen ? ' speaking' : ''}${screen ? ' screen' : ''}`} data-testid={screen ? 'screen-tile' : 'tile'} data-name={name} onDoubleClick={onPin}>
      {showVideo
        ? <VideoTrack trackRef={trackRef} className={mirror ? 'mirror' : ''} />
        : <span className="avatar" style={{ background: colorOf(participant.identity) }}>{initials(name)}</span>}
      {!screen && hands.has(participant.identity) && <span className="tile-hand" role="img" aria-label="已举手">✋</span>}
      {reaction && <span key={reaction.key} className="tile-reaction" role="img" aria-label="回应">{reaction.emoji}</span>}
      {screen && isTrackReference(trackRef) && <InkLayer key={trackRef.publication.trackSid} share={trackRef.publication.trackSid} mine={participant.isLocal} toolbar={focused} />}
      <div className="tile-name">
        {!screen && !micOn && <MicOffIcon />}
        <span>{label}</span>
        {weak && <span className="weak">网络不佳</span>}
      </div>
      <div className="tile-actions">
        <button type="button" aria-label={pinned ? '取消固定' : '固定画面'} title={pinned ? '取消固定' : '固定画面'} aria-pressed={pinned} onClick={onPin}><PinIcon /></button>
        {document.fullscreenEnabled && (
          <button type="button" aria-label="全屏" title="全屏" onClick={() => void (document.fullscreenElement ? document.exitFullscreen() : element.current?.requestFullscreen())}><FullscreenIcon /></button>
        )}
      </div>
    </div>
  );
});
