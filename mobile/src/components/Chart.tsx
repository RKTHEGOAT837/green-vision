import React from "react";
import { Text, View } from "react-native";
import Svg, { Line, Path, Text as SvgText } from "react-native-svg";
import { C } from "./ui";

/** A plain line chart: the series, its min and max, an optional alert line
    (dashed red), and the time span along the bottom. Gaps over 3x the usual
    spacing are drawn as breaks, not joined: a missing hour is not a ramp. */
export function Chart({ data, width, height = 150, digits = 0, unit, spanMs, now, threshold, sim }: {
  data: { t: number; y: number }[]; width: number; height?: number; digits?: number; unit: string;
  spanMs: number; now: number; threshold?: number; sim?: boolean;
}) {
  if (data.length < 2) return <Text style={{ color: C.soft, fontSize: 12.5, paddingVertical: 12 }}>Not enough readings in this period to draw a trend.</Text>;
  const padL = 44, padR = 8, padT = 10, padB = 20;
  const w = width - padL - padR, h = height - padT - padB;
  let lo = Math.min(...data.map(d => d.y)), hi = Math.max(...data.map(d => d.y));
  if (threshold != null) { lo = Math.min(lo, threshold); hi = Math.max(hi, threshold); }
  if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
  const t0 = now - spanMs;
  const X = (t: number) => padL + ((t - t0) / spanMs) * w;
  const Y = (y: number) => padT + h - ((y - lo) / (hi - lo)) * h;
  const gaps = data.slice(1).map((d, i) => d.t - data[i].t).sort((a, b) => a - b);
  const typical = gaps[Math.floor(gaps.length / 2)] || 1;
  let dPath = "";
  data.forEach((d, i) => {
    const brk = i === 0 || d.t - data[i - 1].t > typical * 3 + 60_000;
    dPath += (brk ? "M" : "L") + X(d.t).toFixed(1) + " " + Y(d.y).toFixed(1) + " ";
  });
  const days = spanMs > 2 * 864e5;
  const lab = (t: number) => new Date(t).toLocaleString([], days ? { weekday: "short" } : { hour: "2-digit", minute: "2-digit" });
  return (
    <View>
      <Svg width={width} height={height}>
        <Line x1={padL} y1={padT} x2={padL} y2={padT + h} stroke={C.line} />
        <Line x1={padL} y1={padT + h} x2={padL + w} y2={padT + h} stroke={C.line} />
        <SvgText x={padL - 4} y={padT + 8} fontSize={10} fill={C.soft} textAnchor="end">{hi.toFixed(digits)}</SvgText>
        <SvgText x={padL - 4} y={padT + h} fontSize={10} fill={C.soft} textAnchor="end">{lo.toFixed(digits)}</SvgText>
        <SvgText x={padL - 4} y={padT + h / 2 + 4} fontSize={10} fill={C.soft} textAnchor="end">{unit}</SvgText>
        {threshold != null ? <Line x1={padL} x2={padL + w} y1={Y(threshold)} y2={Y(threshold)} stroke={C.red} strokeDasharray="4 4" /> : null}
        <Path d={dPath} stroke={sim ? C.red : C.green} strokeWidth={2} fill="none" strokeDasharray={sim ? "6 3" : undefined} />
        <SvgText x={padL} y={height - 4} fontSize={10} fill={C.soft}>{lab(t0)}</SvgText>
        <SvgText x={padL + w / 2} y={height - 4} fontSize={10} fill={C.soft} textAnchor="middle">{lab(t0 + spanMs / 2)}</SvgText>
        <SvgText x={padL + w} y={height - 4} fontSize={10} fill={C.soft} textAnchor="end">now</SvgText>
      </Svg>
    </View>
  );
}
