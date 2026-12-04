import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { Track } from '../api/types';
import { usePlayer, type Quality } from '../store/player';
import { activeQualityLabel } from '../lib/quality';

export const QUALITY_OPTIONS: Array<{
  value: Quality;
  label: string;
  shortLabel: string;
  desc: string;
  needsFfmpeg?: boolean;
}> = [
  {
    value: 'auto',
    label: '智能无损（推荐）',
    shortLabel: '智能无损',
    desc: '始终保持原采样率与位深 Bit-exact 无损；移动网络下优先使用同规格 FLAC 省流（首次冷播直传原文件秒开，后台静默缓存 FLAC）'
  },
  {
    value: 'lossless',
    label: '原始文件直传',
    shortLabel: '原始直传',
    desc: '始终直传原始文件，绝不转码'
  },
  {
    value: 'aac256',
    label: '高品质 AAC 256kbps（有损）',
    shortLabel: 'AAC 256k',
    desc: '手动切换，大幅省流，适合极弱网',
    needsFfmpeg: true
  },
  {
    value: 'aac128',
    label: '省流 AAC 128kbps（有损）',
    shortLabel: 'AAC 128k',
    desc: '手动切换，弱网 / 车载最省流量',
    needsFfmpeg: true
  }
];

interface Props {
  track: Track;
  className?: string;
  align?: 'center' | 'right';
}

/**
 * Displays the actual streaming quality and lets the listener switch quality
 * immediately without leaving the player.
 */
export function QualityBadge({ track, className = '', align = 'right' }: Props) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const quality = usePlayer(s => s.quality);
  const activeQuality = usePlayer(s => s.activeQuality);
  const flacPending = usePlayer(s => s.flacPending);
  const setQuality = usePlayer(s => s.setQuality);
  const { data: config } = useQuery({
    queryKey: ['config'],
    queryFn: api.getConfig,
    staleTime: 5 * 60_000
  });
  const transcoding = config?.transcoding !== false;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const label = activeQualityLabel(track, activeQuality) || 'RAW';
  const posClass = align === 'center' ? 'left-1/2 -translate-x-1/2' : 'right-0';
  const titleText = flacPending
    ? '当前直传原始无损（后台缓存同规格 FLAC 中）· 点击切换音质'
    : '点击切换串流音质';

  return (
    <div ref={wrapRef} className="relative inline-flex">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={titleText}
        className={`rounded-full border border-white/15 hover:border-white/30 hover:bg-white/[0.06] transition cursor-pointer ${className}`}
      >
        {label}
      </button>
      {open && (
        <div
          role="menu"
          className={`absolute bottom-full mb-2 ${posClass} z-50 w-64 rounded-xl border border-white/10 p-1.5 shadow-2xl backdrop-blur-xl`}
          style={{ background: 'rgba(18, 18, 22, 0.94)' }}
        >
          <div className="px-2.5 py-1.5 text-[11px] font-medium" style={{ color: 'var(--color-fg-mute)' }}>
            <div>串流音质（立即生效）</div>
            {flacPending && (
              <div className="text-[10px] font-normal mt-0.5 text-white/65">
                当前曲目直传原始无损，后台正在缓存同规格 FLAC
              </div>
            )}
          </div>
          {QUALITY_OPTIONS.map(o => {
            const disabled = !!o.needsFfmpeg && !transcoding;
            const selected = quality === o.value;
            return (
              <button
                key={o.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => {
                  setQuality(o.value);
                  setOpen(false);
                }}
                className={`w-full text-left px-2.5 py-2 rounded-lg transition disabled:opacity-40 disabled:cursor-not-allowed ${
                  selected ? 'bg-white/[0.1] text-white' : 'hover:bg-white/[0.05] text-white/85'
                }`}
              >
                <div className="flex items-center justify-between text-[12px] font-medium">
                  <span>{o.label}</span>
                  {selected && <span className="text-[10px] text-[var(--color-accent)]">当前</span>}
                </div>
                <div className="text-[10px] mt-0.5 leading-snug" style={{ color: 'var(--color-fg-mute)' }}>
                  {o.desc}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
