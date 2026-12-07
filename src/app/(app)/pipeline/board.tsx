"use client";

import { useOptimistic, useState, useTransition, type DragEvent } from "react";
import Link from "next/link";
import { MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatNumber } from "@/lib/format";
import { canMoveManually, manualTargets, suppressesOnEntry } from "@/lib/stage-rules";
import { STAGE_LABEL, type Stage } from "@/lib/stages";
import { cn } from "@/lib/utils";
import { moveStageAction } from "./actions";

export type BoardCard = {
  id: string;
  name: string;
  title: string | null;
  company: string | null;
  owner: string | null;
  sequence: string | null;
  /** e.g. "3 d ago": how long the prospect has been in this stage. */
  since: string;
  /** The signed-in member may move this prospect (its owner, its sender, or an admin). */
  canMove: boolean;
};
export type BoardColumn = { stage: Stage; total: number; cards: BoardCard[]; href: string };
export type BoardGroup = { title: string; hint: string; columns: BoardColumn[] };
export type BoardExit = { stage: Stage; total: number; href: string };

type State = { groups: BoardGroup[]; exits: BoardExit[] };
type Move = { id: string; from: Stage; to: Stage };

function applyMove(state: State, move: Move): State {
  let card: BoardCard | undefined;
  for (const g of state.groups) for (const c of g.columns) if (c.stage === move.from) card = c.cards.find((x) => x.id === move.id);
  return {
    groups: state.groups.map((g) => ({
      ...g,
      columns: g.columns.map((c) => {
        if (c.stage === move.from) return { ...c, total: Math.max(0, c.total - 1), cards: c.cards.filter((x) => x.id !== move.id) };
        if (c.stage === move.to && card) return { ...c, total: c.total + 1, cards: [{ ...card, since: "just now" }, ...c.cards] };
        return c;
      }),
    })),
    exits: state.exits.map((e) => (e.stage === move.to ? { ...e, total: e.total + 1 } : e)),
  };
}

const confirmText = (name: string, to: Stage) =>
  to === "NOT_INTERESTED"
    ? `Mark ${name} as not interested? Their email goes on the suppression list, so nobody in the club will email them again.`
    : `Mark ${name} as do not contact? Their email goes on the suppression list, so nobody in the club will email them again.`;

export function Board({ groups, exits }: { groups: BoardGroup[]; exits: BoardExit[] }) {
  const [state, moveOptimistically] = useOptimistic<State, Move>({ groups, exits }, applyMove);
  const [, startTransition] = useTransition();
  const [drag, setDrag] = useState<{ id: string; name: string; from: Stage } | null>(null);
  const [over, setOver] = useState<Stage | null>(null);

  function move(id: string, name: string, from: Stage, to: Stage) {
    if (!canMoveManually(from, to)) return;
    if (suppressesOnEntry(to) && !window.confirm(confirmText(name, to))) return;
    startTransition(async () => {
      moveOptimistically({ id, from, to });
      const result = await moveStageAction(id, to);
      if (result.ok) toast.success(result.message ?? `Moved to ${STAGE_LABEL[to]}.`);
      else toast.error(result.message);
    });
  }

  /** Drop-target handlers for a stage; they only accept a card that may move there. */
  const target = (stage: Stage) => {
    const accepts = !!drag && canMoveManually(drag.from, stage);
    return {
      accepts,
      props: {
        onDragOver: (e: DragEvent) => {
          if (!accepts) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (over !== stage) setOver(stage);
        },
        onDragLeave: (e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((s) => (s === stage ? null : s));
        },
        onDrop: (e: DragEvent) => {
          e.preventDefault();
          setOver(null);
          if (drag && accepts) move(drag.id, drag.name, drag.from, stage);
          setDrag(null);
        },
      },
    };
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">Closed out</span>
        {state.exits.map((exit) => {
          const t = target(exit.stage);
          return (
            <Link
              key={exit.stage}
              href={exit.href}
              {...t.props}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors hover:bg-muted",
                drag && t.accepts && "border-dashed border-primary/60 bg-primary/5",
                drag && !t.accepts && "opacity-40",
                over === exit.stage && "bg-primary/15",
              )}
            >
              {STAGE_LABEL[exit.stage]}
              <span className="text-muted-foreground tabular-nums">{formatNumber(exit.total)}</span>
            </Link>
          );
        })}
      </div>

      <div className="flex gap-6 overflow-x-auto pb-3">
        {state.groups.map((group) => (
          <section key={group.title} className="flex flex-col gap-2" aria-label={group.title}>
            <div className="flex items-baseline gap-2 px-1">
              <h2 className="text-sm font-medium">{group.title}</h2>
              <p className="text-xs text-muted-foreground">{group.hint}</p>
            </div>
            <div className="flex gap-3">
              {group.columns.map((col) => {
                const t = target(col.stage);
                return (
                  <div
                    key={col.stage}
                    {...t.props}
                    className={cn(
                      "flex w-60 shrink-0 flex-col rounded-lg border border-transparent bg-muted/60 transition-colors",
                      drag && t.accepts && "border-dashed border-primary/60",
                      drag && !t.accepts && drag.from !== col.stage && "opacity-50",
                      over === col.stage && "bg-primary/10",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
                      <h3 className="text-sm font-medium">{STAGE_LABEL[col.stage]}</h3>
                      <span className="text-xs text-muted-foreground tabular-nums">{formatNumber(col.total)}</span>
                    </div>
                    <ul className="flex max-h-[calc(100vh-22rem)] min-h-16 flex-col gap-2 overflow-y-auto px-2 pb-2">
                      {col.cards.map((card) => {
                        const targets = card.canMove ? manualTargets(col.stage) : [];
                        const movable = targets.length > 0;
                        return (
                          <li
                            key={card.id}
                            draggable={movable}
                            onDragStart={(e) => {
                              e.dataTransfer.setData("text/plain", card.id);
                              e.dataTransfer.effectAllowed = "move";
                              setDrag({ id: card.id, name: card.name, from: col.stage });
                            }}
                            onDragEnd={() => {
                              setDrag(null);
                              setOver(null);
                            }}
                            className={cn("rounded-md border bg-card p-2.5 text-sm shadow-xs", movable && "cursor-grab active:cursor-grabbing", drag?.id === card.id && "opacity-50")}
                          >
                            <div className="flex items-start justify-between gap-1">
                              <Link href={`/prospects/${card.id}`} className="min-w-0 font-medium break-words hover:underline" draggable={false}>
                                {card.name}
                              </Link>
                              {movable ? (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button variant="ghost" size="icon-xs" className="-mt-0.5 -mr-1 shrink-0" aria-label={`Move ${card.name} to another stage`}>
                                      <MoreHorizontal />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end" className="w-44">
                                    <DropdownMenuLabel>Move to</DropdownMenuLabel>
                                    <DropdownMenuSeparator />
                                    {targets.map((to) => (
                                      <DropdownMenuItem key={to} onSelect={() => move(card.id, card.name, col.stage, to)}>
                                        {STAGE_LABEL[to]}
                                      </DropdownMenuItem>
                                    ))}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              ) : null}
                            </div>
                            <p className="mt-0.5 text-xs break-words text-muted-foreground">{[card.title, card.company].filter(Boolean).join(" · ")}</p>
                            <p className="mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                              <span className="truncate">{card.owner ?? "Unowned"}</span>
                              <span className="shrink-0">{card.since}</span>
                            </p>
                          </li>
                        );
                      })}
                      {col.total > col.cards.length ? (
                        <li className="px-1 py-1 text-xs">
                          <Link href={col.href} className="text-muted-foreground underline underline-offset-2 hover:text-foreground">
                            See all {formatNumber(col.total)} in the table
                          </Link>
                        </li>
                      ) : null}
                    </ul>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
