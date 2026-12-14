// Two FIFOs in a row; a word offered while the ingress FIFO is full is dropped and counted (test fixture).
module fifo_top (
  input  logic        clk,
  input  logic        rst_n,
  input  logic        in_valid,
  input  logic [31:0] in_data,
  input  logic        out_ready,
  output logic        out_valid,
  output logic [31:0] out_data,
  output logic [15:0] drop_count
);
  logic        ing_full, ing_empty, egr_full, egr_empty;
  logic [31:0] ing_data;

  sync_fifo #(.WIDTH(32), .DEPTH(8)) u_ingress (
    .clk(clk), .rst_n(rst_n),
    .wr_en(in_valid), .wr_data(in_data), .full(ing_full),
    .rd_en(!egr_full), .rd_data(ing_data), .empty(ing_empty)
  );

  sync_fifo #(.WIDTH(32), .DEPTH(4)) u_egress (
    .clk(clk), .rst_n(rst_n),
    .wr_en(!ing_empty), .wr_data(ing_data), .full(egr_full),
    .rd_en(out_ready), .rd_data(out_data), .empty(egr_empty)
  );

  assign out_valid = !egr_empty;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n)
      drop_count <= '0;
    else if (in_valid && ing_full)
      drop_count <= drop_count + 16'd1;
  end
endmodule
