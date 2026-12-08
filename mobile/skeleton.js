const connections = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24], [23, 25], [25, 27],
  [24, 26], [26, 28], [27, 31], [28, 32],
];
const joints = [...new Set(connections.flat()), 0, 7, 8];

function visible(point) {
  return point && (point.visibility ?? 1) >= 0.55 &&
    (point.presence ?? 1) >= 0.55 &&
    point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1;
}

export function createSkeletonOverlay(canvas, video) {
  const context = canvas.getContext('2d');
  return {
    draw(points) {
      if (!context || !video.videoWidth || !video.videoHeight) return;
      const width = video.videoWidth;
      const height = video.videoHeight;
      // The canvas and video share cover sizing and mirroring in CSS.
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.clearRect(0, 0, width, height);
      if (!points) return;
      const size = Math.min(width, height);
      context.lineWidth = Math.max(2, size * 0.005);
      context.lineCap = 'round';
      context.strokeStyle = '#69ffe2';
      context.fillStyle = '#fff8d7';
      context.shadowColor = '#000';
      context.shadowBlur = 4;
      context.beginPath();
      for (const [from, to] of connections) {
        const a = points[from];
        const b = points[to];
        if (!visible(a) || !visible(b)) continue;
        context.moveTo(a.x * width, a.y * height);
        context.lineTo(b.x * width, b.y * height);
      }
      context.stroke();
      const radius = Math.max(2.5, size * 0.008);
      context.beginPath();
      for (const index of joints) {
        const point = points[index];
        if (!visible(point)) continue;
        const x = point.x * width;
        const y = point.y * height;
        context.moveTo(x + radius, y);
        context.arc(x, y, radius, 0, Math.PI * 2);
      }
      context.fill();
    },
  };
}
