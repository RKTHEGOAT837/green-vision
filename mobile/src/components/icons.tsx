import React from "react";
import Svg, { Circle, Path } from "react-native-svg";

type P = { color: any; size?: number };
const S = ({ size = 24, children }: { size?: number; children: React.ReactNode }) =>
  <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">{children}</Svg>;
export const KitIcon = ({ color, size }: P) => <S size={size}><Circle cx={12} cy={12} r={3} fill={color} /><Path d="M6.3 6.3a8 8 0 0 0 0 11.4M17.7 6.3a8 8 0 0 1 0 11.4M8.8 8.8a4.5 4.5 0 0 0 0 6.4M15.2 8.8a4.5 4.5 0 0 1 0 6.4" stroke={color} strokeWidth={2} strokeLinecap="round" /></S>;
export const ChartIcon = ({ color, size }: P) => <S size={size}><Path d="M4 19h16M5 15l4-5 4 3 6-8" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" /></S>;
export const BellIcon = ({ color, size }: P) => <S size={size}><Path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2zM10 20a2 2 0 0 0 4 0" stroke={color} strokeWidth={2} strokeLinejoin="round" /></S>;
export const MapIcon = ({ color, size }: P) => <S size={size}><Path d="M12 21s-6-5.3-6-10a6 6 0 0 1 12 0c0 4.7-6 10-6 10z" stroke={color} strokeWidth={2} /><Circle cx={12} cy={11} r={2.2} fill={color} /></S>;
export const UserIcon = ({ color, size }: P) => <S size={size}><Circle cx={12} cy={8} r={4} stroke={color} strokeWidth={2} /><Path d="M4 20c1.5-4 4.5-5 8-5s6.5 1 8 5" stroke={color} strokeWidth={2} strokeLinecap="round" /></S>;
export const AskIcon = ({ color, size }: P) => <S size={size}><Path d="M4 5h16v11H9l-4 4v-4H4z" stroke={color} strokeWidth={2} strokeLinejoin="round" /><Path d="M8 9.5h8M8 12.5h5" stroke={color} strokeWidth={2} strokeLinecap="round" /></S>;
