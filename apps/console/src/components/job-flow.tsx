"use client";
import { ReactFlow, type Node, type Edge, Position } from "@xyflow/react";
import type { Job, TaskEvent } from "@nginx-release-kit/contracts";
const stages = [
  ["preflight", "发布检查"],
  ["staging", "准备配置"],
  ["testing", "nginx -t"],
  ["reloading", "平滑加载"],
  ["verifying", "访问核验"],
  ["succeeded", "发布完成"],
];
export default function JobFlow({
  job,
  events,
}: {
  job: Job;
  events: TaskEvent[];
}) {
  const seen = new Set(events.map((e) => e.step));
  const nodes: Node[] = stages.map(([state, label], i) => ({
    id: state,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    position: { x: i * 155, y: 10 },
    data: {
      label: (
        <span>
          {seen.has(state) ? "✓ " : ""}
          {label}
        </span>
      ),
    },
    className: `job-flow-node ${job.state === state ? "active" : seen.has(state) ? "complete" : ""}`,
    style: { width: 140 },
    draggable: false,
  }));
  const edges: Edge[] = stages.slice(1).map(([state], i) => ({
    id: `e${i}`,
    source: stages[i][0],
    target: state,
    type: "smoothstep",
  }));
  return (
    <div className="job-flow">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        nodesDraggable={false}
        nodesConnectable={false}
        panOnDrag={false}
        zoomOnScroll={false}
        proOptions={{ hideAttribution: false }}
      />
    </div>
  );
}
