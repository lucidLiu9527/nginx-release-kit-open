"use client";
import { useMemo } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  type Node,
  type Edge,
  Position,
} from "@xyflow/react";
import type { Topology } from "@nginx-release-kit/contracts";
export default function TopologyView({
  topology,
  onSelect,
}: {
  topology: Topology;
  onSelect?: (line: number) => void;
}) {
  const { nodes, edges } = useMemo(() => {
    const counts = new Map<string, number>();
    const n: Node[] = topology.nodes.map((item) => {
      const column =
        item.kind === "listen"
          ? 0
          : item.kind === "server"
            ? 1
            : item.kind === "location"
              ? 2
              : item.kind === "release"
                ? 3
                : 4;
      const row = counts.get(item.kind) ?? 0;
      counts.set(item.kind, row + 1);
      return {
        id: item.id,
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        position: { x: column * 235, y: row * 150 },
        data: {
          label: (
            <div className="flow-node-copy">
              <span>
                {item.kind === "root"
                  ? "磁盘目录"
                  : item.kind === "release"
                    ? "不可变版本"
                    : item.kind === "location"
                      ? "路径匹配"
                      : item.kind === "listen"
                        ? "访问入口"
                        : "站点"}
              </span>
              <strong>{item.label}</strong>
              <small title={item.detail}>{item.detail}</small>
            </div>
          ),
        },
        className: `topology-node ${item.kind}`,
        style: { width: 210 },
        selectable: true,
      };
    });
    const e: Edge[] = topology.edges.map((item) => ({
      ...item,
      type: "smoothstep",
      style: { stroke: "var(--primary)", strokeWidth: 1.5 },
      labelStyle: { fontSize: 11, fill: "var(--muted)" },
      labelBgStyle: { fill: "var(--surface)" },
    }));
    return { nodes: n, edges: e };
  }, [topology]);
  return (
    <div className="flow-canvas" aria-label="Nginx 访问路径拓扑">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        minZoom={0.35}
        maxZoom={1.5}
        nodesDraggable={false}
        nodesConnectable={false}
        onNodeClick={(_, node) => {
          const line = topology.nodes.find((n) => n.id === node.id)?.line;
          if (line) onSelect?.(line);
        }}
      >
        <Background color="var(--line)" gap={22} />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeColor="var(--primary)"
          maskColor="oklch(0.975 0.004 160 / 0.7)"
        />
      </ReactFlow>
    </div>
  );
}
