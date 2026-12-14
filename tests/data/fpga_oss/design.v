// Recording design for tests/data/fpga_oss: a write pointer that feeds a multiply chain (a long path from u_vlsi_fifo_0.reg_wr_ptr).
module m_vlsi_fifo (input i_clk_core, input i_rst_n, input i_wr, input [17:0] i_d, output [35:0] o_q);
  reg [3:0]  reg_wr_ptr;
  reg [35:0] reg_q;
  always @(posedge i_clk_core)
    if (!i_rst_n) reg_wr_ptr <= 0; else if (i_wr) reg_wr_ptr <= reg_wr_ptr + 1'b1;
  wire [17:0] a = {reg_wr_ptr, reg_wr_ptr, reg_wr_ptr, reg_wr_ptr, reg_wr_ptr[1:0]} + i_d;
  always @(posedge i_clk_core) reg_q <= (a * i_d) * (a + i_d);
  assign o_q = reg_q;
endmodule

module m_top (input i_clk_core, input i_rst_n, input i_wr, input [17:0] i_d, output [35:0] o_q);
  m_vlsi_fifo u_vlsi_fifo_0 (.i_clk_core(i_clk_core), .i_rst_n(i_rst_n), .i_wr(i_wr), .i_d(i_d), .o_q(o_q));
endmodule

// iCE40: a 32-bit counter with a synchronous clear and an enable (32 flip-flops, 35 IOs).
module m_ice (input i_clk, input i_clr, input i_en, output [31:0] o_q);
  reg [31:0] q;
  always @(posedge i_clk) if (i_clr) q <= 32'd0; else if (i_en) q <= q + 32'd1;
  assign o_q = q;
endmodule
