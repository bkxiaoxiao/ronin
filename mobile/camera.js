import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';

export function cameraError(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError': return '请在系统或浏览器设置中允许摄像头权限，再重试。';
    case 'NotFoundError': return '没有检测到可用摄像头，请使用带摄像头的设备。';
    case 'NotReadableError': return '摄像头可能正被占用。关闭占用摄像头的应用后重试。';
    default: return error?.message || '无法启动动作识别，请重试。';
  }
}

export async function openPoseCamera({ video, signal, onFrame, onError }) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('摄像头不可用。网页请使用 HTTPS 或 localhost。');
  const trackSettings = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } };
  let stream;
  let model;
  let frame;
  let closed = false;
  function close() {
    closed = true;
    signal.removeEventListener('abort', close);
    cancelAnimationFrame(frame);
    stream?.getTracks().forEach(track => track.stop());
    video.pause();
    video.srcObject = null;
    model?.close();
    model = null;
  }
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { ...trackSettings, facingMode: { ideal: 'user' } },
    });
    signal.throwIfAborted();
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      if (closed) return;
      close();
      onError(new Error('摄像头连接已中断，请重新开启。'));
    }, { once: true });
    video.srcObject = stream;
    await video.play();
    const files = await FilesetResolver.forVisionTasks('/pose');
    signal.throwIfAborted();
    model = await PoseLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: '/pose/pose_landmarker_lite.task', delegate: 'CPU' },
      runningMode: 'VIDEO', numPoses: 1, minPoseDetectionConfidence: 0.55,
      minPosePresenceConfidence: 0.55, minTrackingConfidence: 0.55,
    });
    signal.throwIfAborted();
    let lastAt = -Infinity;
    let lastVideoTime = -1;
    function process(now) {
      if (closed) return;
      try {
        if (video.readyState >= 2 && video.currentTime !== lastVideoTime && now - lastAt >= 65) {
          lastAt = now;
          lastVideoTime = video.currentTime;
          const result = model.detectForVideo(video, now);
          onFrame(result.landmarks[0], now, video.videoWidth / video.videoHeight);
        }
        if (!closed) frame = requestAnimationFrame(process);
      } catch (error) {
        close();
        onError(error);
      }
    }
    frame = requestAnimationFrame(process);
    return close;
  } catch (error) {
    close();
    throw error;
  }
}
