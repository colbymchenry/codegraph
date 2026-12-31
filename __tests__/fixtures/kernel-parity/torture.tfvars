# Variable-definitions file: top-level assignments set root module variables.
region = "us-east-1"
cidr   = var.ignored
tags = {
  a = local.b
}
list = [1, 2, 3]

resource "aws_x" "y" {
  a = var.z
}

# An unrecognized block is walked: its attributes are not top-level, so they
# reference nothing (the parent/grandparent check).
unknown_block {
  inner = var.inner_nested
  deeper "x" {
    leaf = var.leaf_nested
  }
}
