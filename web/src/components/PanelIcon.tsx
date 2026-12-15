'use client';

/**
 * 侧栏面板图标。
 *
 * Kubai 线稿优先（按图标名映射）；映射不到再回落到 img: / app: 图片或字符。
 * 未选中时统一灰色，选中项由文字色（主题色）体现层级。
 */
import { Icon } from '@/components/ui/Icon';
import { kubaiIconFor, KubaiPanelIcon } from '@/components/kubaiIcons';
import { useIconSettings } from '@/components/ui/IconStyle';

/** 导航图标色，与替换前的线稿一致 */
const NAV_ICON_COLOR = '#8a8a8a';

export default function PanelIcon({ icon, size = 28, active = false }: { icon: string; size?: number; active?: boolean }) {
  // 多彩模式交给 KubaiPanelIcon 自己按图标名取色；选中态用 currentColor 跟随文字色
  const colorful = useIconSettings().colorMode === 'colorful';
  const color = active ? 'currentColor' : colorful ? undefined : NAV_ICON_COLOR;
  // Kubai Icons 优先；映射不到再回落到图片 / 字符
  if (kubaiIconFor(icon)) {
    return <KubaiPanelIcon icon={icon} size={size} color={color} />;
  }
  if (icon.startsWith('img:')) {
    const src = icon.slice(4);
    return <img src={src} alt="" width={size} height={size} className="rounded-sm object-cover" />;
  }
  if (icon.startsWith('app:')) {
    const parts = icon.slice(4).split(':');
    const appId = parts[0];
    const assetPath = parts.slice(1).join(':');
    return <img src={`/api/app-store/${appId}/asset/${assetPath}`} alt="" width={size} height={size} className="rounded-sm object-cover" onError={e => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }} />;
  }
  // 字符/emoji 统一过一遍图标注册表；认不出来的才原样显示
  return (
    <>
      <Icon glyph={icon} size={size} color={NAV_ICON_COLOR} />
    </>
  );
}
