# Kernel parity torture fixture for Terraform / OpenTofu (terraform.ts hook).
# Every branch of the visitNode hook; parses with NO errors in the shipped grammar.

terraform {
  required_version = ">= 1.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = var.ver }
  }
  backend "s3" {
    bucket = var.state_bucket
  }
}

provider "aws" {
  region = var.region
}

provider "aws" {
  alias  = "east"
  region = "us-east-1"
}

provider "aws" {
  alias = "first"
  alias = "second"
}

provider "google-beta" {
  alias = "${var.x}"
}

provider "computed" {
  alias = upper("fromcall")
}

variable "region" {
  type    = string
  default = "us-west-2"
}

variable "tags" {}

variable "dup" {}
variable "dup" {}

locals {
  name    = "app-${var.env}"
  merged  = merge(var.tags, { Name = local.name })
  ids     = [for s in aws_subnet.private : s.id if s.enabled]
  by_name = { for k, v in var.map : k => v.id }
  first   = aws_subnet.private[0].id
  legacy  = aws_subnet.private.0.id
  all     = aws_subnet.private.*.id
  splat2  = aws_subnet.private[*].id
  cond    = var.enabled ? module.vpc.vpc_id : data.aws_vpc.default.id
  nested  = module.vpc.outputs.subnet_ids
  bare_m  = module.only
  data1   = data.only_type
  builtin = [each.key, count.index, path.module, terraform.workspace, self.id]
  lits    = [null, true, false, 1.5, "s"]
  plainfn = upper("x")
  bare    = foo
  ops     = -var.neg + local.a * 2 == 3 && !var.flag
  tmpl    = "%{ for x in var.list }${x.name}%{ endfor }%{ if var.on }yes%{ else }no%{ endif }"
  heredoc = <<-EOT
    hello ${var.who} and ${local.name}
  EOT
  emoji   = "🎉🎉${var.emoji_tail}"
}

resource "aws_s3_bucket" "logs" {
  bucket   = "${local.name}-logs"
  provider = aws.east
  count    = var.enabled ? 1 : 0
  tags = {
    Name = var.region
  }
  lifecycle {
    ignore_changes = [tags]
  }
  dynamic "rule" {
    for_each = var.rules
    content {
      id = rule.value.id
    }
  }
  depends_on = [aws_iam_role.r]
}

resource "aws_instance" "web" {
  ami       = data.aws_ami.ubuntu.id
  provider  = google-beta
  subnet_id = aws_subnet.private[count.index].id
  user_data = templatefile("${path.module}/init.sh", { db = module.db.endpoint })
  connection {
    host = self.public_ip
  }
}

resource "aws_eip" "dynamic_provider" {
  provider = var.cond ? aws.a : aws.b
}

resource "aws_eip" "interp_provider" {
  provider = "${aws.interp}"
}

resource "two" "providers" {
  x        = 1
  provider = aws.first
  provider = aws.second
}

data "aws_ami" "ubuntu" {
  most_recent = true
  provider    = aws.east.extra
  filter {
    name   = "name"
    values = [var.ami_pattern]
  }
}

module "vpc" {
  source  = "./modules/vpc"
  version = "1.0"
  cidr    = var.cidr
  name    = local.name
  count   = 2
  providers = {
    aws      = aws.east
    aws.dns  = aws
    "quoted" = aws.q
    fn       = lookup(var.m, "k")
  }
  depends_on = [module.db]
}

module "db" {
  source = "terraform-aws-modules/rds/aws"
  engine = "postgres"
  vpc_id = module.vpc.vpc_id
}

module "up" {
  source = "../shared"
}

module "twice" {
  source    = "git::https://example.com/x"
  source    = "./again"
  providers = { aws = aws.z }
  providers = { aws = aws.zz }
  inp       = 1
}

module "dyn_source" {
  source = var.module_source
  input  = var.thing
}

output "vpc_id" {
  value       = module.vpc.vpc_id
  description = "the vpc"
}

output "bucket" {
  value = aws_s3_bucket.logs.arn
}

moved {
  from = aws_instance.old
  to   = module.vpc.aws_instance.new
}

import {
  to = aws_s3_bucket.logs
  id = "logs-${var.env}"
}

removed {
  from = aws_instance.gone
}

check "health" {
  data "http" "probe" {
    url = "https://${aws_instance.web.public_ip}"
  }
  assert {
    condition     = data.http.probe.status_code == 200
    error_message = "down ${module.vpc.outputs.x}"
  }
}

weird {
  locals {
    inner = var.deep
  }
  resource "nested" "res" {
    a = module.inner.out
  }
  terraform {}
  moved {
    from = a.b
  }
}

resource "label_only" {
  x = var.y
}

resource aws_vpc unquoted {
  cidr_block = var.cidr
}

resource "" "empty" {
  a = var.a
}

resource /* c */ "commented" "head" {
  x = var.g
}

resource "k${var.l}m" "interp_label" {
  x = 1
}

resource "o\"p" "escaped_label" {}

resource "c" "d" { }

locals {
  dup = 1
}

locals "labeled" {
  zz = var.labeled
}

module "m1" { source = "./a" }

# Reference chains (verification round 1): a variable_expr's chain is its
# later named siblings, a comment among them included; the kernel reads them
# from the parent's child list where the reference calls nextNamedSibling.
locals {
  chain_comment     = var.a /* c */ .b
  chain_comment2    = var.a.b /* c */ .c
  chain_long        = module.m.outputs.x[0].y.*.z[1]["k"].w
  chain_paren       = (local.p).q
  chain_index_first = var.list[0][1].name
  chain_splat_full  = aws_x.y[*].z.*.w
  chain_new_index   = local.m["a"].b
  chain_legacy      = aws_x.y.0.id
  chain_cond        = var.c ? local.t.u : data.d.e.f
  chain_fn          = lookup(var.m, "k").attr
  chain_tuple       = [var.a.b, local.c[0].d, module.e.f]
  chain_object      = { (var.k.k2) = local.v.v2, x = data.t.n.attr[0] }
  chain_for         = { for k, v in var.m.n : k => v.id if v.on }
  chain_template    = "${var.t.u}-%{for s in local.l.m}${s.n}%{endfor}"
  chain_heredoc     = <<-EOT
    ${module.h.outputs.o} and ${data.a.b.c}
  EOT
  chain_ops         = -var.n.x + local.o.p * 2 == 3 && !var.f.g
}

resource "aws_x" "chain" {
  provider = aws.east[0]
  count    = length(var.list.items)
  dynamic "d" {
    for_each = local.dd.ee
    content {
      v = d.value.f
    }
  }
}

resource "aws_x" "chain2" {
  provider = (aws.paren)
}

resource "aws_x" "chain3" {
  provider = aws /* c */ .east
}

module "chainprov" {
  source    = "./x"
  providers = { aws = aws.east, google = google.x.y, k = (aws.paren), j = aws /* c */ .j }
  input     = var.i.j
}
