/** 权限规则：后端据此判定，前端据此决定显示哪些按钮 */

/** viewer 只看直播，不进音视频房间 */
export type Role = 'host' | 'cohost' | 'participant' | 'viewer';

export interface MeetingSettings {
  waitingRoom: boolean;
  locked: boolean;
  /** 参会者能否共享屏幕 */
  allowShare: boolean;
  /** 参会者能否自行解除静音 */
  allowUnmute: boolean;
  /** 关闭后参会者只能给主持人发消息 */
  allowChat: boolean;
  /** 观众能否发言到聊天区 */
  allowAudienceChat: boolean;
  /** 参会者能否在白板和共享画面上书写 */
  allowDraw: boolean;
}

export const isManager = (role: Role): boolean => role === 'host' || role === 'cohost';

const RANK: Record<Role, number> = { host: 2, cohost: 1, participant: 0, viewer: 0 };

/** 静音、停止视频、移出等针对某个人的操作：主持人可管所有人，联席主持人不能管主持人 */
export function canManage(actor: Role, target: Role): boolean {
  return isManager(actor) && (actor === 'host' || RANK[target] < RANK.host);
}

/** 任免联席主持人只有主持人能做 */
export const canAssignRole = (actor: Role, target: Role): boolean => actor === 'host' && (target === 'cohost' || target === 'participant');

export interface PublishRights { speak: boolean; share: boolean }

export function publishRights(role: Role, settings: MeetingSettings, speakAllowed: boolean): PublishRights {
  if (isManager(role)) return { speak: true, share: true };
  if (role === 'viewer') return { speak: false, share: false };
  return { speak: settings.allowUnmute || speakAllowed, share: settings.allowShare };
}

export const canDraw = (role: Role, settings: MeetingSettings): boolean => isManager(role) || (role === 'participant' && settings.allowDraw);

export function canChat(role: Role, settings: MeetingSettings, target: Role | 'everyone' | 'audience'): boolean {
  if (role === 'viewer') return target === 'audience' && settings.allowAudienceChat;
  if (target === 'viewer') return false;
  return isManager(role) || settings.allowChat || (target !== 'everyone' && target !== 'audience' && isManager(target));
}
