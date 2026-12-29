import type { ReactNode } from 'react';

const icon = (children: ReactNode) => () => (
  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
const mic = <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" /></>;
const cam = <><rect x="3" y="6.5" width="12.5" height="11" rx="2.5" /><path d="m15.5 11 5.5-3v8l-5.5-3" /></>;
const slash = <path d="M4 4l16 16" />;

export const MicIcon = icon(mic);
export const MicOffIcon = icon(<>{mic}{slash}</>);
export const CamIcon = icon(cam);
export const CamOffIcon = icon(<>{cam}{slash}</>);
export const ShareIcon = icon(<><rect x="3" y="4.5" width="18" height="12.5" rx="2" /><path d="M12 14V8m-2.5 2.2L12 7.7l2.5 2.5M8.5 20.5h7" /></>);
export const PeopleIcon = icon(<><circle cx="9" cy="8.5" r="3.2" /><path d="M3 19c.5-3.4 2.8-5.2 6-5.2s5.500 1.800 6 5.200M16 5.600a3 3 0 0 1 0 5.800M17.500 14.200c2 .6 3.200 2.200 3.500 4.800" /></>);
export const GridIcon = icon(<><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></>);
export const SpeakerViewIcon = icon(<><rect x="3" y="4" width="13" height="16" rx="1.8" /><path d="M19 5h2M19 12h2M19 19h2" /></>);
export const InviteIcon = icon(<><path d="M10 14a4 4 0 0 0 5.700 0l3-3A4 4 0 0 0 13 5.300l-1 1" /><path d="M14 10a4 4 0 0 0-5.700 0l-3 3a4 4 0 0 0 5.700 5.700l1-1" /></>);
export const LeaveIcon = icon(<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M4 12h11m-3.500-3.500L15 12l-3.500 3.500" />);
export const CaretIcon = icon(<path d="m7 14 5-5 5 5" />);
export const PinIcon = icon(<path d="M9 4h6l-1 6 3 3H7l3-3-1-6ZM12 13v7" />);
export const FullscreenIcon = icon(<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />);
export const CloseIcon = icon(<path d="M6 6l12 12M18 6 6 18" />);
export const ChatIcon = icon(<path d="M5 5h14a1.500 1.500 0 0 1 1.500 1.500v9A1.500 1.500 0 0 1 19 17h-7l-4.500 3.500V17H5a1.500 1.500 0 0 1-1.500-1.500v-9A1.500 1.500 0 0 1 5 5ZM8 9.500h8M8 12.500h5" />);
export const ReactIcon = icon(<><circle cx="12" cy="12" r="8.500" /><path d="M8.500 14.200c.8 1.200 2 1.800 3.500 1.800s2.700-.6 3.500-1.800M9.200 9.500v.6M14.800 9.500v.6" /></>);
export const PollIcon = icon(<path d="M5 20V11M12 20V4M19 20v-6M3.500 20h17" />);
export const MoreIcon = icon(<path d="M5.500 12h.01M12 12h.01M18.500 12h.01" strokeWidth="3" />);
export const RecordIcon = icon(<><circle cx="12" cy="12" r="8.500" /><circle cx="12" cy="12" r="3.500" fill="currentColor" /></>);
export const HandIcon = icon(<path d="M8 12.500V6a1.500 1.500 0 0 1 3 0v5-6.500a1.500 1.500 0 0 1 3 0V11 6.500a1.500 1.500 0 0 1 3 0V14c0 4-2.300 6.500-5.500 6.500-2.700 0-4-1.200-5.300-3.500L4.300 13.600c-.8-1.500 1.200-2.700 2.200-1.400L8 14" />);
export const BoardIcon = icon(<><rect x="3" y="4" width="18" height="13" rx="2" /><path d="m8 13 5.500-5.500 2 2L10 15H8v-2ZM9 20.500h6" /></>);
export const CaptionIcon = icon(<><rect x="3" y="5" width="18" height="14" rx="2.500" /><path d="M7 11h4M13 11h4M7 15h7M16 15h1" /></>);
export const QuestionIcon = icon(<><circle cx="12" cy="12" r="8.500" /><path d="M9.800 9.700a2.300 2.300 0 1 1 3.300 2.200c-.7.4-1.100.8-1.100 1.600M12 16.300h.01" /></>);
