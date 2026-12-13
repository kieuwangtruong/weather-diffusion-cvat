# Hướng dẫn rà và sửa bounding box trên CVAT · Team G6

> Bản chép từ nhật ký của Team G6 trong repo A-049 (`nhat-ky-tuan/tuan5/huong_dan_qc_cvat.md`), bỏ mã số thành viên. Bản gốc là bản cập nhật chính.

Dùng guide này cho ảnh BDD100K đã chuyển sang **nhiều mây, sương mù, mưa hoặc tuyết**. Box có sẵn kế thừa từ nhãn BDD100K gốc. Mục tiêu là giúp mô hình học từ nhãn khớp với vật thể còn thấy trên ảnh đã chuyển thời tiết.

## 1. Nhận lô và mở ảnh

1. Nhận **ZIP `*-cvat.zip` prelabel gốc** và tên lô từ người phụ trách. Giữ bản ZIP đó để chạy đối chiếu sau.
2. Nếu đã có task được giao, mở task đó và vào **Job**. Nếu được giao tự import, vào project → **Actions → Import dataset → COCO 1.0**, chọn nguyên ZIP rồi đợi import xong. Mở task mới và kiểm tra số ảnh, danh sách lớp, box trên ảnh đầu. [Tài liệu import CVAT](https://docs.cvat.ai/docs/dataset_management/import-datasets/)
3. Trong **Objects**, chọn box cần sửa. Kéo box hoặc cạnh box để chỉnh vị trí, chọn lại lớp nếu nhãn sai. Khi thêm box, chọn **Rectangle → Shape** và chọn lớp tương ứng. [Cách tạo và sửa Rectangle](https://docs.cvat.ai/docs/annotation/manual-annotation/shapes/shape-mode-basics/)

## 2. Quy tắc duyệt từng box

| Tình huống trên ảnh đã chuyển thời tiết | Cách xử lý |
|---|---|
| Vật thể còn nhận ra, box đúng vị trí và đúng lớp | **Giữ nguyên.** |
| Vật thể còn thấy nhưng box bị lệch hoặc quá rộng | **Chỉnh box** theo biên vật thể xác định được. Với vật thể bị cắt ở mép ảnh, giữ tọa độ trong khung hình. |
| Box đúng vị trí nhưng sai lớp | **Đổi lớp** khi có dấu hiệu đủ rõ. Ví dụ xe con bị gán `bus` thì đổi sang `car`. |
| Vật thể thuộc bộ lớp của lô, nhìn thấy rõ và chưa có nhãn | **Thêm một box.** Kiểm tra box lân cận trước để tránh tạo trùng. |
| Cùng một vật thể có hai box hoặc box trỏ vào vệt sáng, bóng phản chiếu hay một vật thể đã biến mất | **Bỏ box sai hoặc box trùng.** Giữ box còn khớp nếu vật thể vẫn hiện diện. |
| Bị che một phần, sương dày hoặc quá tối | Phóng to, đối chiếu ảnh nguồn nếu có. **Giữ hoặc chỉnh** khi còn xác nhận được vật thể và lớp trên ảnh sinh. Nếu vẫn mơ hồ, ghi lại ca đó để lead xem. |

- **Rà tất cả box trong ảnh**, kể cả ảnh YOLO báo Pass. Cùng một ảnh có thể giữ xe còn thấy và bỏ xe đã mất. Dùng ảnh gốc để tìm vị trí cần kiểm tra, rồi quyết định dựa trên ảnh sinh.
- **Giữ đúng 10 lớp** có trong gói. Các lớp là `car`, `truck`, `bus`, `train`, `pedestrian`, `rider`, `bike`, `motor`, `traffic light`, `traffic sign`.
- **Với mưa, sương mù và ảnh đêm**, ưu tiên xe và người ở xa, đèn giao thông nhỏ, vùng lóe đèn và phản xạ mặt đường. **Với tuyết và nhiều mây**, rà biển báo, người đi bộ và biên xe ở vùng sáng hoặc thiếu tương phản.
- **Nếu cả ảnh bị biến dạng hoặc quá tối để dùng**, giữ frame trong task và ghi tên file, số frame, lớp nếu xác định được và lý do. Lead quyết định loại ảnh trước khi train. [Ví dụ giữ, chỉnh và bỏ box từ pilot mưa đêm](https://github.com/namhai923/weather-diffusion-N3-08A/blob/codex/bdd100k-night-rain-pilot/docs/mvp/results.md#ba-ví-dụ-trước-và-sau-qc)

## 3. Lưu và export nhãn đã sửa

1. Duyệt đủ frame, giữ nguyên tên ảnh và tên lớp rồi bấm **Save** trong Job. Kiểm tra các ca cần lead xem đã được ghi lại.
2. Từ **Task → Actions → Export task dataset**, chọn **COCO 1.0**, để **Save images** tắt và tải ZIP. Xuất toàn bộ task tương ứng với baseline đã nhận để notebook đối chiếu đủ ảnh. [Tài liệu export CVAT](https://docs.cvat.ai/docs/dataset_management/export-datasets/)
3. Đặt tên file dạng **`ten--ten-lo.zip`**. Ví dụ Bắc duyệt lô mưa đêm thì dùng `bac--rain_night-01.zip`. Giữ hai dấu gạch ngang để notebook tự nhận tên người duyệt.

## 4. Tự đối chiếu rồi gửi lại cho lead

Tải hai file từ repo A-049 của Team G6 (cần quyền truy cập repo).

- [Notebook `kaggle_cvat_qc_compare.ipynb`](https://github.com/AI20K-Build-Phase-Cohort-5/A-049/blob/main/source-tool/cvat-qc-compare/kaggle_cvat_qc_compare.ipynb?raw=1)
- [Bộ công cụ `weathergen-cvat-toolkit.zip`](https://github.com/AI20K-Build-Phase-Cohort-5/A-049/blob/main/source-tool/cvat-qc-compare/weathergen-cvat-toolkit.zip?raw=1)

Import file `.ipynb` vào Kaggle ở chế độ **Private** và chọn **Accelerator = None**. Nén chung ZIP công cụ, ZIP prelabel gốc và ZIP COCO đã sửa thành `cvat-qc-input.zip`. Giữ nguyên ba ZIP bên trong và upload gói ngoài bằng **Add Input**.

```text
cvat-qc-input.zip
├── weathergen-cvat-toolkit.zip
├── rain_night-01-cvat.zip
└── bac--rain_night-01.zip
```

1. Bấm **Run All**. Cell đầu sẽ tìm baseline và đọc tên thành viên từ tên file có dấu `--`. Nếu giữ tên export gốc, điền cặp `("bac", "ten-file-export.zip")` trong danh sách `REVIEWS` ở cell đầu. Kiểm tra số lô và số file nhãn khớp với phần đã nộp.
2. Cell tiếp theo hiện bảng tổng hợp. Cell cuối hiển thị ảnh có nhiều box thay đổi nhất theo mặc định. Điền `MEMBER`, `IMAGE` hoặc `BATCH` ở cell cuối nếu muốn xem một ảnh cụ thể.
3. Tải **`weathergen-cvat-qc-…zip`** từ **Output → `/kaggle/working`**. Giải nén và mở `index.html` nếu muốn rà thêm các ảnh khác.
4. Gửi lead **ZIP COCO đã sửa**, **ZIP báo cáo đối chiếu** và **ghi chú những ảnh còn tranh luận**. Lead chốt một bản nhãn cuối cho mỗi lô trước khi đóng gói dữ liệu train.
