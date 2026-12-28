`timescale 1ns/1ps
module smoke;
  logic i_pclk=0, i_preset_n=1, i_psel=0, i_penable=0, i_pwrite=0;
  logic [15:0] i_paddr=0;
  logic [31:0] i_pwdata=0;
  logic [3:0] i_pstrb=0;
  logic [2:0] i_pprot=0;
  wire [31:0] o_prdata;
  wire o_pready, o_pslverr, o_intr_timer;
  integer checks = 0;
  m_rvt_top dut(.*);
  always #5 i_pclk=~i_pclk;
  task automatic reset_dut();
    @(negedge i_pclk); i_preset_n=0;
    repeat (4) @(negedge i_pclk);
    i_preset_n=1;
  endtask
  task automatic access_reg(input logic wr, input logic [15:0] a, input logic [31:0] data, output logic [31:0] r);
    @(negedge i_pclk); i_psel=1; i_pwrite=wr; i_paddr=a; i_pwdata=data; i_pstrb=wr ? 4'hf : 0;
    @(negedge i_pclk); i_penable=1;
    @(posedge i_pclk);
    if (o_pready !== 1 || o_pslverr !== 0) $fatal(1,"protocol error");
    r=o_prdata;
    @(negedge i_pclk); i_penable=0; i_psel=0; i_pwrite=0; i_pstrb=0;
  endtask
  task automatic apb_read(input logic [15:0] a, output logic [31:0] r);
    access_reg(0,a,0,r);
  endtask
  task automatic apb_write(input logic [15:0] a,input logic [31:0] v);
    logic [31:0] unused;
    access_reg(1,a,v,unused);
  endtask
  `define TC_CASE(id) $display("case %s",id);
  `define TC_CHECK(expr,msg) begin checks=checks+1; if ((expr)!==1'b1) $fatal(1,"%s",msg); end
  // GENERATED_CASE
  initial begin
    tc_901_reset_readback();
    $display("PASS %0d checks",checks);
    $finish;
  end
  initial #10000 $fatal(1,"timeout");
endmodule
