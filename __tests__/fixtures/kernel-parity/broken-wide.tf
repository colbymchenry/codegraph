# A broken Terraform file outside ASCII: it defers (policy Ascii). Grüße.
variable "grüße" {
  default = "ü😀"
}

resource "aws_s3_bucket" "b" {
  bucket = "hallo-ü😀" ]
  tags = {
    Name = var.region
  }
}

output "größe" {
  value = aws_s3_bucket.b.id
}
