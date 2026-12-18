/**
 * SVG 棋盘组件（官方版图版，2026-08 素材化重做）。
 *
 * 底图 = 官方版图扫描（/assets/board.jpg，6144 坐标系，几何见 board/geometry.ts）；
 * 动态层全部叠加在印刷元素上：
 * - 已建产业 = 官方板块图（产业-等级-玩家色，翻面用背面图），资源数叠图标角标；
 * - 已建连接 = 沿印刷运河/铁路折线的玩家色描边；
 * - 商人位 = 官方商人板块图 + 啤酒桶；煤/铁市场 = 印刷格上叠方块；
 * - VP/收入 = 环轨上的玩家色标记；城市名 = 中文铭牌覆盖英文印刷名；
 * - 可选中槽位/连线 = 黄铜色发光高亮（点击热区为透明 rect/line，契约见测试）。
 *
 * 交互契约（BoardSvg.test 守护）：
 * g.board-location[data-location]、rect.board-slot[data-location][data-slot-index]、
 * line.board-link[data-link-index]（含 .board-link-built/.highlighted）、
 * g.board-merchant-group[data-merchant]、.tile-resources。
 */
import type { ReactElement } from 'react';
import type { IndustryType, LocationId, MerchantId, PlayerIndex } from '@brass/engine';
import { LINKS, LINK_EXTRA_ENDPOINTS, LOCATIONS, MERCHANTS, incomeLevelAt } from '@brass/engine';
import type { FilteredState } from '@brass/protocol';
import {
  BOARD_SIZE,
  CITY_LABEL,
  COAL_MARKET_CELLS,
  DECK_RECTS,
  INCOME_TRACK,
  IRON_MARKET_CELLS,
  LINK_MIDPOINTS,
  MARKET_CELL_SIZE,
  MERCHANT_GEOM,
  SLOT_CENTERS,
  SLOT_RECTS,
  SLOT_SIZE,
  TURN_BARRELS,
  TURN_MONEY,
  VP_TRACK,
  locationAnchor,
  merchantAnchor,
} from './geometry';
import type { SlotRect } from './geometry';
import { LOCATION_ZH, merchantName } from '../game/display';

/** 官方玩家色：P0 紫 / P1 黄 / P2 橙 / P3 青（与官方板块底色一致）。 */
export const PLAYER_COLORS = ['#8e6bb0', '#d9a832', '#c05a30', '#f0ece2'];
/** 玩家色英文键（素材文件名用）。 */
export const PLAYER_COLOR_KEYS = ['purple', 'yellow', 'orange', 'teal'] as const;

/** 产业配色与中文标注（面板/行动描述共用）。 */
export const INDUSTRY_STYLE: Record<IndustryType, { fill: string; label: string }> = {
  cotton: { fill: '#b8524a', label: '棉' },
  manufacturer: { fill: '#c78a3b', label: '造' },
  pottery: { fill: '#a0558f', label: '陶' },
  coal: { fill: '#3a3f4a', label: '煤' },
  iron: { fill: '#c76b2a', label: '铁' },
  brewery: { fill: '#8f7a3a', label: '酿' },
};

export interface SlotRef {
  location: LocationId;
  slotIndex: number;
}

export interface BoardHighlights {
  slots?: SlotRef[];
  /** 己方改建目标(槽内有己方更低级板块,可被同级更高级板块覆盖):虚线圈 + 「改建」标。 */
  overbuildSlots?: SlotRef[];
  links?: number[];
  /** 可建城市级高亮（选产业/城市卡时，所有可放置地点的外框）。 */
  locations?: LocationId[];
  /** 啤酒源高亮(match 效果):有余量的自有酒厂地点与有桶商人位。 */
  beerSources?: { locations?: LocationId[]; merchants?: MerchantId[] };
  /** 煤/铁源高亮:来源选择器激活时可点选的矿/厂槽位(已占用槽上的青色虚线圈)。 */
  resourceSources?: SlotRef[];
  /** 可售贸易商高亮(卖出流:选了板块后能收这块货的贸易商,整位圈而非酒桶)。 */
  sellMerchants?: MerchantId[] | undefined;
}

/** 行动聚光灯：某玩家刚执行的行动在棋盘上的高亮目标（约 5 秒，GameScreen 驱动）。 */
export interface ActionSpotlight {
  player: PlayerIndex;
  locations: LocationId[];
  links: number[];
}

export interface BoardSvgProps {
  state: FilteredState;
  highlights?: BoardHighlights | undefined;
  spotlight?: ActionSpotlight | null | undefined;
  /** AI 思考中的座位（顺位轨头像呼吸灯）。 */
  thinkingSeats?: readonly PlayerIndex[] | undefined;
  /** 高亮座位(顺位轨头像光圈):跟随播报舞台;缺省按当前行动玩家。 */
  highlightSeat?: PlayerIndex | null | undefined;
  /** 建造预览:非贴合预览 token 盖在目标槽位(确认前,切换城市即跟随)。 */
  buildPreview?: { location: LocationId; slotIndex: number; industry: IndustryType; player: PlayerIndex } | null | undefined;
  /** 拖拽悬停吸附预览(拖到合法槽附近时临时显示新板块覆盖,松手/移开即消)。 */
  dragSnapPreview?: { location: LocationId; slotIndex: number; industry: IndustryType; player: PlayerIndex } | null | undefined;
  /** 啤酒匹配线(resolved 卖货):啤酒来源 → 卖货地点(虚线动效)。 */
  beerMatches?: { from: LocationId | MerchantId; to: LocationId }[] | undefined;
  /** 铺路预览:点选中的连线,暂放一个半透明玩家连接牌(确认前可改选,跟随移动)。 */
  linkPreview?: { links: number[]; player: PlayerIndex; era: 'canal' | 'rail' } | null | undefined;
  onSlotClick?: ((location: LocationId, slotIndex: number) => void) | undefined;
  onLinkClick?: ((linkIndex: number) => void) | undefined;
  /** 点贸易商位商品图案(卖出流:选贸易商;顺序约束由 ActionDraft 裁决)。 */
  onMerchantClick?: ((merchant: MerchantId) => void) | undefined;
  /** 点贸易商上侧酒桶图标(卖出流:选该商人的桶为啤酒来源)。 */
  onMerchantBeerClick?: ((merchant: MerchantId, tileIndex: number) => void) | undefined;
}

function playerColor(player: PlayerIndex): string {
  return PLAYER_COLORS[player] ?? '#7f8c8d';
}

/** 啤酒立桶全场统一尺寸(酒厂/商人位相同)。 */
const BEER_TOKEN_SIZE = 84;

/**
 * 立起的啤酒桶（与版图印刷图案区分）：原木琥珀桶身 + 椭圆顶面 + 桶箍两道 +
 * 底部投影,"立起来"的立体感。全场统一按中心+尺寸渲染(酒厂/商人位同大小)。
 */
function StandingBeer({ cx, cy, size }: { cx: number; cy: number; size: number }): ReactElement {
  const s = size;
  const top = cy - s * 0.42;
  const bodyH = s * 0.68;
  const rx = s * 0.3;
  const ry = s * 0.085;
  const bottom = top + bodyH;
  return (
    <g className="board-merchant-beer" pointerEvents="none">
      {/* 底部投影 */}
      <ellipse cx={cx} cy={bottom + ry * 0.8} rx={rx * 1.2} ry={ry} fill="#000" opacity={0.45} />
      {/* 桶身(明亮金黄,与暗色版图底色拉开) */}
      <path
        d={`M ${cx - rx} ${top} L ${cx - rx} ${bottom} A ${rx} ${ry} 0 0 0 ${cx + rx} ${bottom} L ${cx + rx} ${top} Z`}
        fill="#c78f2e"
        stroke="#3d2706"
        strokeWidth={s * 0.045}
      />
      {/* 侧面高光 */}
      <rect
        x={cx - rx * 0.58}
        y={top + s * 0.06}
        width={rx * 0.3}
        height={bodyH - s * 0.12}
        rx={s * 0.06}
        fill="#e6c98a"
        opacity={0.4}
      />
      {/* 桶箍两道 */}
      <path
        d={`M ${cx - rx} ${top + bodyH * 0.35} A ${rx} ${ry} 0 0 0 ${cx + rx} ${top + bodyH * 0.35}`}
        fill="none"
        stroke="#45300c"
        strokeWidth={s * 0.035}
      />
      <path
        d={`M ${cx - rx} ${top + bodyH * 0.68} A ${rx} ${ry} 0 0 0 ${cx + rx} ${top + bodyH * 0.68}`}
        fill="none"
        stroke="#45300c"
        strokeWidth={s * 0.035}
      />
      {/* 顶面(亮金,立体感来源) */}
      <ellipse cx={cx} cy={top} rx={rx} ry={ry} fill="#e9b94c" stroke="#3d2706" strokeWidth={s * 0.045} />
    </g>
  );
}

/** 版图有效区域（6144 扫描件四边有大片暗边，viewBox 只取版图本体）。 */
export const BOARD_VIEW = { x: 990, y: 990, size: 4200 };

function tileImage(industry: IndustryType, level: number, player: PlayerIndex, flipped: boolean): string {
  const color = PLAYER_COLOR_KEYS[player] ?? 'purple';
  return `${import.meta.env.BASE_URL}tiles/${industry}-${level}-${color}${flipped ? '-back' : ''}.png`;
}

/** 连线渲染几何：回缩端点 ta/tb、路径点串、主方向角（deg，ta→tb）。 */
function linkGeom(
  a: { x: number; y: number },
  b: { x: number; y: number },
  mid: { x: number; y: number } | undefined,
): { m: { x: number; y: number }; pts: string; angle: number } {
  const m = mid ?? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const trim = (p: { x: number; y: number }): { x: number; y: number } => {
    const dx = m.x - p.x;
    const dy = m.y - p.y;
    const len = Math.hypot(dx, dy) || 1;
    const t = Math.min(150, len * 0.4) / len;
    return { x: Math.round(p.x + dx * t), y: Math.round(p.y + dy * t) };
  };
  const ta = trim(a);
  const tb = trim(b);
  const angle = (Math.atan2(tb.y - ta.y, tb.x - ta.x) * 180) / Math.PI;
  return { m, pts: `${ta.x},${ta.y} ${m.x},${m.y} ${tb.x},${tb.y}`, angle };
}

/** 连线路径点：端点锚点 → 投影中点 → 端点锚点（沿印刷运河/铁路）。端点向中点回缩，避免压住槽位。 */
function linkPath(a: { x: number; y: number }, b: { x: number; y: number }, mid: { x: number; y: number } | undefined): string {
  return linkGeom(a, b, mid).pts;
}

/** 煤/铁方块（官方即纯色木方块，圆角+顶面高光）。 */
function Cube({ x, y, size, fill }: { x: number; y: number; size: number; fill: string }): ReactElement {
  return (
    <g>
      <rect x={x - size / 2} y={y - size / 2} width={size} height={size} rx={size * 0.12} fill={fill} stroke="#1a1208" strokeWidth={size * 0.06} />
      <rect x={x - size / 2 + size * 0.12} y={y - size / 2 + size * 0.1} width={size * 0.76} height={size * 0.28} rx={size * 0.08} fill="#ffffff" opacity={0.3} />
    </g>
  );
}

/** 已建板块上的资源 token 布局：板块底部两行（最多 6 个），啤酒桶用官方图标。 */
function ResourceTokens({ cx, cy, industry, count }: { cx: number; cy: number; industry: IndustryType; count: number }): ReactElement {
  const perRow = 3;
  const gap = industry === 'brewery' ? 88 : 52; // 立桶更宽,间距防叠
  const tokens = [];
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / perRow);
    const col = i % perRow;
    const rowCount = Math.min(count - row * perRow, perRow);
    const x = cx + (col - (rowCount - 1) / 2) * gap;
    const y = cy + SLOT_SIZE / 2 - 66 + row * 46;
    tokens.push(
      industry === 'brewery' ? (
        // 酒厂商用立桶(与商人位同尺寸)
        <StandingBeer key={i} cx={x} cy={y} size={BEER_TOKEN_SIZE} />
      ) : (
        <Cube key={i} x={x} y={y} size={44} fill={industry === 'coal' ? '#1f2329' : '#c76b2a'} />
      ),
    );
  }
  return <g className="tile-resource-tokens">{tokens}</g>;
}

/** 连线 token 尺寸（中点的玩家色连接牌，沿线路方向旋转）。 */
const LINK_TOKEN_W = 190;
const LINK_TOKEN_H = 76;

/** 已建连线：中点放玩家连接牌（实物即玩家色船/车牌），运河=驳船 / 铁路=火车（按建造时时代）。 */
function BuiltLinkToken({ mid, angle, player, era }: { mid: { x: number; y: number }; angle: number; player: PlayerIndex; era: 'canal' | 'rail' }): ReactElement {
  return (
    <g className="link-token" transform={`rotate(${Math.round(angle)} ${mid.x} ${mid.y})`} pointerEvents="none">
      <rect
        x={mid.x - LINK_TOKEN_W / 2}
        y={mid.y - LINK_TOKEN_H / 2}
        width={LINK_TOKEN_W}
        height={LINK_TOKEN_H}
        rx={18}
        fill={playerColor(player)}
        stroke="#14100a"
        strokeWidth={6}
      />
      <image
        href={`${import.meta.env.BASE_URL}${era === 'canal' ? 'link-canal.png' : 'link-rail.png'}`}
        x={mid.x - 46}
        y={mid.y - 26}
        width={92}
        height={52}
        preserveAspectRatio="xMidYMid meet"
      />
    </g>
  );
}

/** 牌堆：卡面横置(与版图凹槽同向,旋转 90°)。mode 'stagger' = 右下大步进错位
 * (百搭堆,逐张可辨);mode 'count' = 整齐一摞 + 堆顶大号余量数字(主牌堆)。 */
function DeckStack({
  rect,
  count,
  img,
  testid,
  mode,
}: {
  rect: { x: number; y: number; w: number; h: number };
  count: number;
  img: string;
  testid: string;
  mode: 'stagger' | 'count';
}): ReactElement {
  const dispW = rect.w - 130;
  const dispH = Math.round((dispW * 250) / 351);
  const cards = Array.from({ length: count }, (_, i) => {
    const dx = mode === 'stagger' ? i * 18 : 0;
    const dy = mode === 'stagger' ? i * 13 : 0;
    const cx = rect.x + 8 + dispW / 2 + dx;
    const cy = rect.y + 8 + dispH / 2 + dy;
    return (
      <g key={i} transform={`rotate(90 ${Math.round(cx)} ${Math.round(cy)})`}>
        <image
          href={img}
          x={Math.round(cx - dispH / 2)}
          y={Math.round(cy - dispW / 2)}
          width={dispH}
          height={dispW}
        />
      </g>
    );
  });
  return (
    <g className="deck-stack" data-testid={testid}>
      {cards}
      {mode === 'count' && count > 0 ? (
        <text
          x={Math.round(rect.x + rect.w / 2)}
          y={Math.round(rect.y + rect.h / 2 + 70)}
          textAnchor="middle"
          fontSize={190}
          fontWeight={700}
          fill="#f0c964"
          stroke="#14100a"
          strokeWidth={14}
          paintOrder="stroke"
        >
          {count}
        </text>
      ) : null}
    </g>
  );
}

export function BoardSvg({ state, highlights, spotlight, highlightSeat, thinkingSeats, buildPreview, dragSnapPreview, beerMatches, linkPreview, onSlotClick, onLinkClick, onMerchantClick, onMerchantBeerClick }: BoardSvgProps): ReactElement {
  const highlightedLinks = new Set(highlights?.links ?? []);
  const highlightedSlots = new Set((highlights?.slots ?? []).map((s) => `${s.location}:${s.slotIndex}`));
  const overbuildSlots = new Set((highlights?.overbuildSlots ?? []).map((s) => `${s.location}:${s.slotIndex}`));
  const resourceSources = new Set((highlights?.resourceSources ?? []).map((s) => `${s.location}:${s.slotIndex}`));
  const highlightedLocations = new Set(highlights?.locations ?? []);
  const beerSourceLocs = new Set(highlights?.beerSources?.locations ?? []);
  const beerSourceMerchants = new Set(highlights?.beerSources?.merchants ?? []);
  const sellMerchantsSet = new Set(highlights?.sellMerchants ?? []);
  const builtByLink = new Map<number, { player: PlayerIndex; era: 'canal' | 'rail' }>();
  for (const l of state.board.links) builtByLink.set(l.linkIndex, { player: l.player, era: l.era });

  const anchorOf = (id: LocationId | MerchantId): { x: number; y: number } =>
    id in MERCHANT_GEOM ? merchantAnchor(id as MerchantId) : locationAnchor(id as LocationId);

  // 市场已填格 = 最贵 filled 格（索引 length-filled .. length-1），见 engine/market.ts。
  const coalFilledFrom = COAL_MARKET_CELLS.length - state.coalMarket;
  const ironFilledFrom = IRON_MARKET_CELLS.length - state.ironMarket;

  // 连线 token 收集后置于所有槽位/板块之上渲染（中点常与槽位重叠，不能被板块图盖住）
  const linkTokens: ReactElement[] = [];
  for (const l of state.board.links) {
    const link = LINKS[l.linkIndex]!;
    const g = linkGeom(anchorOf(link.a), anchorOf(link.b), LINK_MIDPOINTS[l.linkIndex]);
    linkTokens.push(
      <BuiltLinkToken key={`link-token-${l.linkIndex}`} mid={g.m} angle={g.angle} player={l.player} era={l.era} />,
    );
  }

  return (
    <svg
      className="board-svg"
      viewBox={`${BOARD_VIEW.x} ${BOARD_VIEW.y} ${BOARD_VIEW.size} ${BOARD_VIEW.size}`}
      role="img"
      aria-label="Brass: Birmingham 棋盘"
    >
      <defs>
        <filter id="hl-glow" x="-40%" y="-40%" width="180%" height="180%">
          <feDropShadow dx={0} dy={0} stdDeviation={18} floodColor="#f0c964" floodOpacity={0.95} />
        </filter>
      </defs>

      {/* 官方版图底图 */}
      <image className="board-image" href={`${import.meta.env.BASE_URL}board.jpg`} x={0} y={0} width={BOARD_SIZE} height={BOARD_SIZE} />

      {/* 已建连接（玩家色描边，沿印刷路径）+ 连线点击热区 */}
      <g className="board-links">
        {LINKS.map((link, i) => {
          const a = anchorOf(link.a);
          const b = anchorOf(link.b);
          const mid = LINK_MIDPOINTS[i];
          const builtBy = builtByLink.get(i);
          const built = builtBy !== undefined;
          const hl = highlightedLinks.has(i);
          const cls = ['board-link', built ? 'board-link-built' : '', hl ? 'highlighted' : ''].filter(Boolean).join(' ');
          const pts = linkPath(a, b, mid);
          const extras = LINK_EXTRA_ENDPOINTS[i] ?? [];
          return (
            <g key={`link-${i}`}>
              {hl && !built ? (
                <>
                  <polyline
                    className="board-link-hl"
                    points={pts}
                    fill="none"
                    stroke="#f0c964"
                    strokeWidth={16}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    opacity={0.85}
                    filter="url(#hl-glow)"
                    pointerEvents="none"
                  />
                  {/* 中点可点提示牌：让可建目标在板上一眼可见 */}
                  {mid !== undefined ? (
                    <g className="link-hl-chip" pointerEvents="none">
                      <rect
                        x={mid.x - 44}
                        y={mid.y - 44}
                        width={88}
                        height={88}
                        rx={16}
                        fill="#f0c964"
                        opacity={0.9}
                        filter="url(#hl-glow)"
                      />
                      <text x={mid.x} y={mid.y + 20} textAnchor="middle" fontSize={56} fill="#241b0b" fontWeight={700}>
                        +
                      </text>
                    </g>
                  ) : null}
                </>
              ) : null}
              {/* 透明粗热区（保留 data-link-index 契约）——沿印刷路径的折线,
                  不能用 a→b 直弦:大弯连线(gloucester-redditch 凸出 413、
                  coventry-nuneaton 268、stafford-stone 225)印刷路径会整个落在弦外 */}
              <polyline
                className={cls}
                data-link-index={i}
                points={pts}
                fill="none"
                stroke="transparent"
                strokeWidth={160}
                strokeLinecap="round"
                strokeLinejoin="round"
                onClick={onLinkClick ? () => onLinkClick(i) : undefined}
              />
              {extras.map((extra) => {
                const e = anchorOf(extra);
                const m = mid ?? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
                return (
                  <g key={`link-${i}-${extra}`}>
                    <line
                      className="board-link-branch"
                      data-link-index={i}
                      x1={m.x}
                      y1={m.y}
                      x2={e.x}
                      y2={e.y}
                      stroke="transparent"
                      strokeWidth={140}
                      strokeLinecap="round"
                      onClick={onLinkClick ? () => onLinkClick(i) : undefined}
                    />
                  </g>
                );
              })}
            </g>
          );
        })}
      </g>

      {/* 产业槽位：已建板块图 + 资源角标 + 高亮/点击热区 */}
      <g className="board-locations">
        {Object.entries(LOCATIONS).map(([id]) => {
          const centers = SLOT_CENTERS[id as LocationId] ?? [];
          const rects = SLOT_RECTS[id as LocationId] ?? [];
          const placed = state.board.slots[id as LocationId] ?? [];
          return (
            <g className="board-location" data-location={id} key={id}>
              {/* 可建城市级高亮:选产业/城市卡时外框框出所有可放置地点 */}
              {highlightedLocations.has(id as LocationId) && rects.length > 0
                ? (() => {
                    const pad = 26;
                    const x = Math.min(...rects.map((r) => r.x)) - pad;
                    const y = Math.min(...rects.map((r) => r.y)) - pad;
                    const w = Math.max(...rects.map((r) => r.x + r.w)) - x + pad;
                    const h = Math.max(...rects.map((r) => r.y + r.h)) - y + pad;
                    return (
                      <rect
                        className="board-loc-hl"
                        data-testid={`loc-hl-${id}`}
                        x={x}
                        y={y}
                        width={w}
                        height={h}
                        rx={18}
                        fill="none"
                        stroke="#f0c964"
                        strokeWidth={6}
                        filter="url(#hl-glow)"
                        pointerEvents="none"
                      />
                    );
                  })()
                : null}
              {centers.map((c, si) => {
                const tile = placed[si] ?? null;
                const hl = highlightedSlots.has(`${id}:${si}`);
                const overbuildHl = tile !== null && overbuildSlots.has(`${id}:${si}`);
                const resourceHl = tile !== null && resourceSources.has(`${id}:${si}`);
                // 印刷框精确矩形(几何标定);兜底退回中心方块
                const r = rects[si] ?? { x: c.x - SLOT_SIZE / 2, y: c.y - SLOT_SIZE / 2, w: SLOT_SIZE, h: SLOT_SIZE };
                const fresh =
                  tile !== null &&
                  spotlight != null &&
                  tile.player === spotlight.player &&
                  spotlight.locations.includes(id as LocationId);
                return (
                  <g key={`${id}-slot-${si}`}>
                    {tile ? (
                      <g pointerEvents="none">
                        {/* 贴合印刷框;刚放上的(聚光灯窗口内)带一点倾斜+立体感,过后回正 */}
                        <g
                          className={fresh ? 'tile-fresh' : undefined}
                          transform={fresh ? `rotate(3 ${r.x + r.w / 2} ${r.y + r.h / 2})` : undefined}
                        >
                          <image
                            className="board-tile"
                            style={onSlotClick ? { cursor: 'pointer' } : undefined}
                            href={tileImage(tile.tile.industry, tile.tile.level, tile.player, tile.flipped)}
                            x={r.x}
                            y={r.y}
                            width={r.w}
                            height={r.h}
                          />
                        </g>
                        {tile.resources > 0 && !tile.flipped ? (
                          <>
                            <ResourceTokens cx={r.x + r.w / 2} cy={r.y + r.h / 2} industry={tile.tile.industry} count={tile.resources} />
                            <g className="tile-resources">
                              <rect x={r.x + r.w - 62} y={r.y + r.h - 62} width={62} height={62} rx={12} fill="#14100a" opacity={0.85} />
                              <text x={r.x + r.w - 31} y={r.y + r.h - 18} textAnchor="middle" fontSize={40} fill="#f3e9c8">
                                {tile.resources}
                              </text>
                            </g>
                          </>
                        ) : null}
                      </g>
                    ) : null}
                    {hl && !tile ? (
                      /* 极淡通透底色(只降低 fill 不透明度),不糊掉印刷双图标;
                         高对比亮黄描边 + CSS 描边脉冲,小屏仍清晰可辨 */
                      <rect
                        className="board-slot-hl"
                        x={r.x}
                        y={r.y}
                        width={r.w}
                        height={r.h}
                        rx={16}
                        fill="#ffe27a"
                        fillOpacity={0.08}
                        stroke="#ffe066"
                        strokeWidth={12}
                        filter="url(#hl-glow)"
                        pointerEvents="none"
                      />
                    ) : null}
                    {/* 煤/铁源候选:已占用槽上的青色虚线圈(与建造实线圈/改建金虚线区分) */}
                    {resourceHl ? (
                      <rect
                        x={r.x + 10}
                        y={r.y + 10}
                        width={r.w - 20}
                        height={r.h - 20}
                        rx={14}
                        fill="none"
                        stroke="#7ec8e3"
                        strokeWidth={7}
                        strokeDasharray="16 10"
                        filter="url(#hl-glow)"
                        pointerEvents="none"
                      />
                    ) : null}
                    {/* 己方改建目标:虚线圈 + 「改建」标(与空槽实线圈区分) */}
                    {overbuildHl ? (
                      <g pointerEvents="none">
                        <rect
                          x={r.x + 4}
                          y={r.y + 4}
                          width={r.w - 8}
                          height={r.h - 8}
                          rx={16}
                          fill="none"
                          stroke="#f0c964"
                          strokeWidth={8}
                          strokeDasharray="22 14"
                          filter="url(#hl-glow)"
                        />
                        <rect x={r.x + r.w / 2 - 52} y={r.y - 44} width={104} height={48} rx={12} fill="#f0c964" opacity={0.92} filter="url(#hl-glow)" />
                        <text x={r.x + r.w / 2} y={r.y - 10} textAnchor="middle" fontSize={34} fontWeight={700} fill="#241b0b">
                          改建
                        </text>
                      </g>
                    ) : null}
                    <rect
                      className={`board-slot${hl ? ' highlighted' : ''}`}
                      style={onSlotClick ? { cursor: 'pointer' } : undefined}
                      data-location={id}
                      data-slot-index={si}
                      x={r.x}
                      y={r.y}
                      width={r.w}
                      height={r.h}
                      fill="transparent"
                      onClick={onSlotClick ? () => onSlotClick(id as LocationId, si) : undefined}
                    />
                  </g>
                );
              })}
              {/* 城市中文铭牌（默认在英文印刷横幅正下方，遮路城侧置——几何校订） */}
              {CITY_LABEL[id as LocationId] ? (
                <g className="city-label" pointerEvents="none">
                  {(() => {
                    const name = LOCATION_ZH[id] ?? LOCATIONS[id as LocationId]?.name ?? id;
                    const lp = CITY_LABEL[id as LocationId]!;
                    const w = name.length * 50 + 40;
                    return (
                      <>
                        <rect
                          x={lp.x - w / 2}
                          y={lp.y - 34}
                          width={w}
                          height={68}
                          rx={10}
                          fill="#14100a"
                          opacity={0.82}
                          stroke="#8a6d3b"
                          strokeWidth={2}
                        />
                        <text
                          x={lp.x}
                          y={lp.y + 16}
                          textAnchor="middle"
                          fontSize={44}
                          fill="#f0d89a"
                          fontFamily="'Songti SC', 'Noto Serif SC', serif"
                        >
                          {name}
                        </text>
                      </>
                    );
                  })()}
                </g>
              ) : null}
            </g>
          );
        })}
      </g>

      {/* 商人位：官方商人板块贴框 + 啤酒桶格(立桶);英文名下方标中文 */}
      <g className="board-merchants">
        {(Object.keys(MERCHANTS) as MerchantId[]).map((id) => {
          const geom = MERCHANT_GEOM[id];
          const m = state.merchants[id];
          const tilesCx = geom.tiles.reduce((s, r) => s + r.x + r.w / 2, 0) / geom.tiles.length;
          const tilesTop = Math.min(...geom.tiles.map((r) => r.y));
          // 中文标紧贴英文铭牌下方:oxford/gloucester 的铭牌在更高处(下方是奖励徽),
          // 与其余商人位共用 tilesTop-18 会错落到奖励徽下方,故单独上移
          const labelDy = id === 'oxford' || id === 'gloucester' ? -74 : -18;
          return (
            <g className="board-merchant-group" data-merchant={id} key={id}>
              <text
                x={tilesCx}
                y={tilesTop + labelDy}
                textAnchor="middle"
                fontSize={40}
                fill="#e3d3a8"
                stroke="#14100a"
                strokeWidth={7}
                paintOrder="stroke"
                pointerEvents="none"
              >
                {merchantName(id)}
              </text>
              {geom.tiles.map((r, ti) => {
                const type = m?.tiles[ti];
                if (type === undefined) return null;
                return (
                  <image
                    key={`${id}-tile-${ti}`}
                    className="board-merchant-tile"
                    href={`${import.meta.env.BASE_URL}merchants/${type}.png`}
                    x={r.x}
                    y={r.y}
                    width={r.w}
                    height={r.h}
                    style={onMerchantClick ? { cursor: 'pointer' } : undefined}
                    onClick={onMerchantClick ? () => onMerchantClick(id) : undefined}
                  />
                );
              })}
              {geom.beer.map((r, bi) => {
                // 啤酒格:按板块格逐格渲染(桶绑在格旁,空的格保持印刷空框);与酒厂商用同尺寸。
                // 选酒只认酒桶图标点击(商品图案=选贸易商,分离)
                const filled = m?.barrels?.[bi] === true;
                return (
                  <g key={`${id}-beer-${bi}`}>
                    {filled ? (
                      <StandingBeer cx={r.x + r.w / 2} cy={r.y + r.h / 2} size={BEER_TOKEN_SIZE} />
                    ) : null}
                    <rect
                      x={r.x}
                      y={r.y}
                      width={r.w}
                      height={r.h}
                      fill="transparent"
                      style={onMerchantBeerClick && filled ? { cursor: 'pointer' } : undefined}
                      onClick={onMerchantBeerClick && filled ? () => onMerchantBeerClick(id, bi) : undefined}
                    />
                  </g>
                );
              })}
            </g>
          );
        })}
      </g>

      {/* 煤/铁市场：已填格叠方块 */}
      <g className="board-markets" pointerEvents="none">
        {COAL_MARKET_CELLS.map((p, i) =>
          i >= coalFilledFrom ? <Cube key={`coal-${i}`} x={p.x} y={p.y} size={MARKET_CELL_SIZE * 0.8} fill="#1f2329" /> : null,
        )}
        {IRON_MARKET_CELLS.map((p, i) =>
          i >= ironFilledFrom ? <Cube key={`iron-${i}`} x={p.x} y={p.y} size={MARKET_CELL_SIZE * 0.8} fill="#c76b2a" /> : null,
        )}
      </g>

      {/* 左侧三牌堆:本时代待摸牌堆/万能产业/万能城市——错位堆叠,依稀可数余量;
          余量直接读 state(deck.count / wildSupply),reset/回放天然一致 */}
      <g className="board-decks" pointerEvents="none">
        <DeckStack rect={DECK_RECTS.draw} count={state.deck.count} img={`${import.meta.env.BASE_URL}cards/back.png`} testid="deck-stack-draw" mode="count" />
        <DeckStack rect={DECK_RECTS.wildIndustry} count={state.wildSupply.industry} img={`${import.meta.env.BASE_URL}cards/wild-industry.png`} testid="deck-stack-wild-industry" mode="stagger" />
        <DeckStack rect={DECK_RECTS.wildLocation} count={state.wildSupply.location} img={`${import.meta.env.BASE_URL}cards/wild-location.png`} testid="deck-stack-wild-location" mode="stagger" />
      </g>

      {/* 连线 token 顶层渲染（不被板块图遮挡） */}
      <g className="board-link-tokens">{linkTokens}</g>

      {/* 铺路预览:点选中的连线暂放半透明玩家连接牌(确认前可改选,跟随移动) */}
      {linkPreview !== null && linkPreview !== undefined ? (
        <g className="link-preview" pointerEvents="none" opacity={0.62}>
          {linkPreview.links.map((li) => {
            const link = LINKS[li];
            if (!link) return null;
            const g = linkGeom(anchorOf(link.a), anchorOf(link.b), LINK_MIDPOINTS[li]);
            return (
              <g key={`link-preview-${li}`} data-testid={`link-preview-${li}`}>
                <polyline
                  points={g.pts}
                  fill="none"
                  stroke={playerColor(linkPreview.player)}
                  strokeWidth={12}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <BuiltLinkToken mid={g.m} angle={g.angle} player={linkPreview.player} era={linkPreview.era} />
              </g>
            );
          })}
        </g>
      ) : null}

      {/* 建造预览:确认前把非贴合预览 token 盖在目标槽位(倾斜+半透明) */}
      {buildPreview
        ? (() => {
            const r = SLOT_RECTS[buildPreview.location]?.[buildPreview.slotIndex];
            const def = state.players[buildPreview.player]?.tiles.find(
              (t) => t.industry === buildPreview.industry,
            );
            if (r === undefined || def === undefined) return null;
            const cx = r.x + r.w / 2;
            const cy = r.y + r.h / 2;
            return (
              <g
                className="build-preview"
                data-testid="build-preview"
                pointerEvents="none"
                transform={`rotate(4 ${cx} ${cy})`}
                opacity={0.85}
              >
                <image
                  href={tileImage(buildPreview.industry, def.level, buildPreview.player, false)}
                  x={r.x}
                  y={r.y}
                  width={r.w}
                  height={r.h}
                />
              </g>
            );
          })()
        : null}

      {/* 拖拽悬停吸附预览:半透明新板块盖在候选槽(己方改建槽 = 覆盖低级板块的视觉) */}
      {dragSnapPreview && !buildPreview
        ? (() => {
            const r = SLOT_RECTS[dragSnapPreview.location]?.[dragSnapPreview.slotIndex];
            const def = state.players[dragSnapPreview.player]?.tiles.find(
              (t) => t.industry === dragSnapPreview.industry,
            );
            if (r === undefined || def === undefined) return null;
            return (
              <g className="drag-snap-preview" data-testid="drag-snap-preview" pointerEvents="none" opacity={0.72}>
                <image
                  href={tileImage(dragSnapPreview.industry, def.level, dragSnapPreview.player, false)}
                  x={r.x}
                  y={r.y}
                  width={r.w}
                  height={r.h}
                />
              </g>
            );
          })()
        : null}

      {/* 啤酒源高亮 + 匹配线(match 效果):有余量的自有酒厂/商人桶金圈,卖货时虚线连到卖货地点 */}
      {beerSourceLocs.size > 0 || beerSourceMerchants.size > 0 ? (
        <g className="beer-sources" pointerEvents="none">
          {Object.entries(SLOT_RECTS).flatMap(([loc, rects]) => {
            if (!beerSourceLocs.has(loc as LocationId)) return [];
            const placed = state.board.slots[loc as LocationId] ?? [];
            return rects.map((r, si) => {
              const t = placed[si];
              if (!t || t.tile.industry !== 'brewery' || t.resources <= 0) return null;
              return (
                <rect
                  key={`beer-src-${loc}-${si}`}
                  className="beer-source-ring"
                  x={r.x - 8}
                  y={r.y - 8}
                  width={r.w + 16}
                  height={r.h + 16}
                  rx={16}
                  fill="none"
                  stroke="#e8c96a"
                  strokeWidth={7}
                />
              );
            });
          })}
          {(Object.keys(MERCHANT_GEOM) as MerchantId[]).flatMap((id) => {
            // 酒桶高亮:按当前有桶的桶位框逐格圈(位置直接参考桶框,不再用计数徽标位)
            if (!beerSourceMerchants.has(id)) return [];
            const m = state.merchants[id];
            return MERCHANT_GEOM[id].beer.flatMap((r, bi) => {
              if (m?.barrels?.[bi] !== true) return [];
              return [
                <rect
                  key={`beer-src-m-${id}-${bi}`}
                  className="beer-source-ring"
                  x={r.x - 10}
                  y={r.y - 10}
                  width={r.w + 20}
                  height={r.h + 20}
                  rx={14}
                  fill="none"
                  stroke="#e8c96a"
                  strokeWidth={7}
                />,
              ];
            });
          })}
          {(Object.keys(MERCHANT_GEOM) as MerchantId[]).map((id) => {
            // 可售贸易商整位高亮(圈整个贸易商板块区,不圈酒桶)
            if (!sellMerchantsSet.has(id)) return null;
            const rects = MERCHANT_GEOM[id].tiles;
            if (rects.length === 0) return null;
            const x0 = Math.min(...rects.map((r) => r.x)) - 16;
            const y0 = Math.min(...rects.map((r) => r.y)) - 16;
            const x1 = Math.max(...rects.map((r) => r.x + r.w)) + 16;
            const y1 = Math.max(...rects.map((r) => r.y + r.h)) + 16;
            return (
              <rect
                key={`sell-merchant-${id}`}
                className="sell-merchant-ring"
                x={x0}
                y={y0}
                width={x1 - x0}
                height={y1 - y0}
                rx={18}
                fill="none"
                stroke="#f0c964"
                strokeWidth={9}
                opacity={0.9}
              />
            );
          })}
        </g>
      ) : null}
      {beerMatches && beerMatches.length > 0 ? (
        <g className="beer-matches" pointerEvents="none">
          {beerMatches.map((m, i) => {
            const from = anchorOf(m.from);
            const to = anchorOf(m.to);
            return (
              <line
                key={`beer-match-${i}`}
                className="beer-match-line"
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                stroke="#e8c96a"
                strokeWidth={10}
                strokeDasharray="26 18"
                strokeLinecap="round"
              />
            );
          })}
        </g>
      ) : null}

      {/* 顺位轨:头像嵌左侧大桶,右侧数字桶上椭圆块放本轮花费(1/5/15 钱币堆) */}
      <g className="board-turn-track" pointerEvents="none">
        <defs>
          {state.turnOrder.map((_seat, rank) => (
            <clipPath key={`turn-clip-${rank}`} id={`turn-clip-${rank}`}>
              <circle cx={TURN_BARRELS[rank]!.x} cy={TURN_BARRELS[rank]!.y} r={105} />
            </clipPath>
          ))}
        </defs>
        {state.turnOrder.map((seat, rank) => {
          const b = TURN_BARRELS[rank]!;
          const m = TURN_MONEY[rank]!;
          const spent = state.players[seat]!.spentThisRound;
          const isCurrent = (highlightSeat ?? state.turnOrder[state.currentPlayerIdx]) === seat;
          const thinking = thinkingSeats?.includes(seat) ?? false;
          const colorKey = PLAYER_COLOR_KEYS[seat] ?? 'purple';
          return (
            <g
              key={`turn-${seat}`}
              data-turn-seat={seat}
              className={isCurrent ? 'current' : thinking ? 'thinking' : undefined}
            >
              <image
                href={`${import.meta.env.BASE_URL}players/${colorKey}.png`}
                x={b.x - 105}
                y={b.y - 105}
                width={210}
                height={210}
                clipPath={`url(#turn-clip-${rank})`}
              />
              <circle
                cx={b.x}
                cy={b.y}
                r={105}
                fill="none"
                stroke={playerColor(seat)}
                strokeWidth={8}
              />
              {/* 当前玩家:白色光环画在最外圈,不遮玩家色内圈 */}
              {isCurrent ? (
                <circle
                  className="current-ring"
                  cx={b.x}
                  cy={b.y}
                  r={121}
                  fill="none"
                  stroke="#f5f2e8"
                  strokeWidth={11}
                />
              ) : null}
              {/* 行动播报(5s):行动者头像脉冲光环——非地图目标动作(研发/贷款/搜寻/过)
                  也在地图上同步亮起,与面板脉冲同窗(spotlight?.player === seat) */}
              {spotlight?.player === seat ? (
                <circle
                  className="spotlight-avatar-pulse"
                  cx={b.x}
                  cy={b.y}
                  r={121}
                  fill="none"
                  stroke="#ffffff"
                  strokeWidth={7}
                />
              ) : null}
              {/* 本轮已行动(含 0 开销的纯贷款)即显示钱数椭圆;未行动不显示 */}
              {spent > 0 || rank < state.currentPlayerIdx || (rank === state.currentPlayerIdx && state.actionsThisTurn > 0) ? (
                <g className="turn-money-oval" data-testid={`turn-spent-${seat}`}>
                  <ellipse cx={m.x} cy={m.y} rx={108} ry={56} fill="#14100a" opacity={0.88} stroke="#8a6d3b" strokeWidth={3} />
                  {/* 钱数:黄色加大居中(深色描边保证可读;不再叠钱币堆) */}
                  <text
                    x={m.x}
                    y={m.y + 21}
                    textAnchor="middle"
                    fontSize={62}
                    fill="#ffd94d"
                    fontWeight={800}
                    stroke="#14100a"
                    strokeWidth={8}
                    paintOrder="stroke"
                  >
                    £{spent}
                  </text>
                </g>
              ) : null}
            </g>
          );
        })}
      </g>

      {/* 行动聚光灯：刚执行的行动目标高亮（玩家色脉冲，GameScreen 约 5 秒后清除） */}
      {spotlight ? (
        <g className="board-spotlight" pointerEvents="none">
          {spotlight.links.map((i) => {
            const link = LINKS[i];
            if (!link) return null;
            const g = linkGeom(anchorOf(link.a), anchorOf(link.b), LINK_MIDPOINTS[i]);
            return (
              <g
                key={`sp-link-${i}`}
                transform={`rotate(${Math.round(g.angle)} ${g.m.x} ${g.m.y})`}
              >
                <rect
                  className="board-spotlight-pulse"
                  x={g.m.x - LINK_TOKEN_W / 2 - 16}
                  y={g.m.y - LINK_TOKEN_H / 2 - 16}
                  width={LINK_TOKEN_W + 32}
                  height={LINK_TOKEN_H + 32}
                  rx={26}
                  fill="none"
                  stroke={playerColor(spotlight.player)}
                  strokeWidth={12}
                />
              </g>
            );
          })}
          {spotlight.locations.map((loc) => {
            // 优先用精准校准的 SLOT_RECTS(与 token 渲染同一份框),
            // 不存在该地点/特殊条目的矩形时安全回退到 SLOT_CENTERS 中心点。
            const rects = SLOT_RECTS[loc] ?? [];
            const pts = rects.length > 0 ? [] : SLOT_CENTERS[loc] ?? [];
            const xs = rects.length > 0 ? rects.flatMap((r) => [r.x, r.x + r.w]) : pts.map((p) => p.x);
            const ys = rects.length > 0 ? rects.flatMap((r) => [r.y, r.y + r.h]) : pts.map((p) => p.y);
            if (xs.length === 0 || ys.length === 0) return null;
            const pad = rects.length > 0 ? 46 : 130;
            const x = Math.min(...xs) - pad;
            const y = Math.min(...ys) - pad;
            const w = Math.max(...xs) - Math.min(...xs) + pad * 2;
            const h = Math.max(...ys) - Math.min(...ys) + pad * 2;
            return (
              <rect
                key={`sp-loc-${loc}`}
                className="board-spotlight-pulse"
                x={x}
                y={y}
                width={w}
                height={h}
                rx={36}
                fill="none"
                stroke={playerColor(spotlight.player)}
                strokeWidth={12}
              />
            );
          })}
        </g>
      ) : null}

      {/* VP / 收入轨玩家标记：VP 用六边形(与收入圆形区分);收入圆形加大,x 与 VP 同列 */}
      <g className="board-tracks" pointerEvents="none">
        {state.players.map((p, i) => {
          // 引擎允许负分（负收入不足付时 VP 兜底，可为负）——轨道最低 0，
          // 负分固定显示在 0 位；0-99 正常落位，>99 按环回绕
          const vp = VP_TRACK[p.vp >= 0 ? p.vp % 100 : 0]!;
          const inc = INCOME_TRACK[Math.max(0, Math.min(99, p.incomeSpace))]!;
          const dx = (i - 1.5) * 30;
          const r = 36;
          const hex = Array.from({ length: 6 }, (_, k) => {
            const a = (Math.PI / 3) * k - Math.PI / 6;
            return `${vp.x + dx + r * Math.cos(a)},${vp.y + r * Math.sin(a)}`;
          }).join(' ');
          return (
            <g key={`track-${i}`}>
              <polygon points={hex} fill={playerColor(i)} stroke="#14100a" strokeWidth={6} />
              <circle cx={inc.x + dx} cy={inc.y} r={30} fill={playerColor(i)} stroke="#f3e9c8" strokeWidth={5} />
            </g>
          );
        })}
      </g>
    </svg>
  );
}

/** 收入等级（供面板显示用，避免各处重复引入 engine helper）。 */
export { incomeLevelAt };
