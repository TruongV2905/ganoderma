/**
 * Pipeline prompts strictly aligned with FRONTEND_INTEGRATION_GUIDE.md
 * - Removed deleted tools: verify_batch, generate_version, drive_upload
 * - Background/plumbing tools run implicitly via DSH without cluttering the UI
 */

export const FLOW_PROMPTS = {
  /**
   * Step 1 (after drive_download or direct):
   * scan_images -> process_images -> vision_triage -> roboflow_upload
   */
  syncDriveFullChain: (domain: string) =>
    [
      'Thực hiện trọn chuỗi xử lý ảnh từ Google Drive lên Roboflow cho workspace hiện tại:',
      '1. Đảm bảo đã có run đang mở (gọi create_run nếu chưa có).',
      '2. Gọi scan_images trên source: "images/incoming" để tính SHA-256 và loại trùng lặp.',
      '3. Gọi process_images theo batch mode (sourceDir: "images/incoming", destinationDir: "images/processed").',
      `4. Gọi vision_triage theo batch mode (sourceDir: "images/processed", provider: "auto", context: { domain: "${domain}" }) để tự động phân loại KEPT / BORDERLINE / REJECTED.`,
      '5. Gọi roboflow_upload theo batch mode với sourceDir: "images/processed" để đẩy toàn bộ ảnh đạt chuẩn lên Roboflow.',
      '6. Tóm tắt ngắn gọn bằng tiếng Việt: số ảnh đã xử lý, số ảnh KEPT/BORDERLINE/REJECTED, số ảnh đẩy lên Roboflow thành công và nhắc người dùng lên Roboflow vẽ bounding box + tạo Dataset Version mới rồi quay lại bấm Train AI.',
    ].join('\n'),

  /**
   * Step 2: Train AI
   * export_yolo(latest) -> audit_dataset -> probe_hardware -> transition WAITING_TRAIN_APPROVAL -> propose start_training
   */
  trainAiPrepare: () =>
    [
      'Người dùng vừa bấm nút "Train AI" sau khi đã tạo Dataset Version mới trên Roboflow. Hãy thực hiện đúng trình tự sau:',
      '1. Đảm bảo đã có run hợp lệ (hoặc tạo run mới bằng create_run nếu cần).',
      '2. Gọi export_yolo (mặc định versionId: "latest") để tải Dataset Version mới nhất từ Roboflow về datasets/v<N>/ và chuẩn hóa data.yaml.',
      '3. Gọi audit_dataset trên dataset vừa export (bắt buộc passed === true mới đi tiếp).',
      '4. Gọi probe_hardware để kiểm tra CPU, RAM, GPU NVIDIA, VRAM và trạng thái CUDA trong PyTorch.',
      '5. Nếu probe_hardware trả TORCH_CPU_ONLY hoặc NO_GPU_CPU_DISALLOWED, dừng lại và báo rõ cho người dùng.',
      '6. Nếu dataset đạt chuẩn và phần cứng sẵn sàng, gọi transition_run_stage sang "WAITING_TRAIN_APPROVAL", sau đó đề xuất cấu hình training an toàn trong giới hạn config.yaml và gọi start_training (chưa có approvalId) để kích hoạt cổng APPROVAL_REQUIRED hiển thị thẻ "Xác nhận Train" trên giao diện. Tuyệt đối không tự bịa approvalId.',
    ].join('\n'),

  /**
   * Optional CUDA fix when probe_hardware reports TORCH_CPU_ONLY
   */
  bootstrapCudaGpu: () =>
    'Người dùng xác nhận cài đặt PyTorch CUDA cho GPU NVIDIA. Gọi bootstrap_python_env({ confirm: true, profile: "gpu", force: true }) và báo cáo kết quả kiểm tra CUDA sau khi cài. Không tự chạy training.',

  /**
   * Step 3 - Branch A: Workspace already has models/production/best.pt
   */
  evaluateBranchA: () =>
    [
      'Chạy đánh giá so sánh Model (Nhánh A — đã có models/production/best.pt):',
      '1. Chuyển stage sang EVALUATING nếu chưa ở EVALUATING.',
      '2. Gọi eval_golden_set với chính xác: modelRole: "both", goldenDataYaml: "golden_test_set/data.yaml", baselineModelPath: "models/production/best.pt", candidateModelPath là đường dẫn file best.pt vừa train trong run hiện tại, config: { imgsz: 640, batch: 8, workers: 0 }. (Bỏ qua goldenChecksum để tool tự tính và xác minh bất biến).',
      '3. Gọi compare_models({ baseline: {}, candidate: {} }) để tính delta và khuyến nghị.',
      '4. Gọi generate_report để lưu báo cáo JSON và Markdown vào artifacts/.',
      '5. Tóm tắt kết quả mAP50, mAP50-95, Precision, Recall, Delta và khuyến nghị (PROMOTE_CANDIDATE hoặc KEEP_BASELINE). Không tự ghi đè models/production/best.pt.',
    ].join('\n'),

  /**
   * Step 3 - Branch B: User uploaded a .pt file to models/uploaded/<file>.pt
   * Per guide: baselineModelPath = <model mới train>, candidateModelPath = models/uploaded/<file>.pt
   */
  evaluateBranchB: (uploadedModelRelPath: string) =>
    [
      `Chạy so sánh lại Model (Nhánh B) với file model tại "${uploadedModelRelPath}":`,
      '1. Gán đúng vai trò theo quy ước: baselineModelPath = đường dẫn file best.pt mới train của run hiện tại (model cũ), candidateModelPath = "' +
        uploadedModelRelPath +
        '" (model mới vừa thêm).',
      '2. Gọi eval_golden_set với chính xác: modelRole: "both", goldenDataYaml: "golden_test_set/data.yaml", baselineModelPath và candidateModelPath như trên, config: { imgsz: 640, batch: 8, workers: 0 }. (Bỏ qua goldenChecksum để tool tự tính và xác minh bất biến).',
      '3. Gọi compare_models({ baseline: {}, candidate: {} }) để đối chiếu và tính delta.',
      '4. Gọi generate_report để xuất báo cáo vào artifacts/.',
      '5. Tóm tắt bảng kết quả mAP50, mAP50-95, Precision, Recall, Delta và khuyến nghị.',
    ].join('\n'),
};
