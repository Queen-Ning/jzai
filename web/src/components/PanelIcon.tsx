'use client';

export default function PanelIcon({ icon, size = 28 }: { icon: string; size?: number }) {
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
  return <>{icon}</>;
}
