# A Ruby file with errors kept local, one shape each (kernel-error-trees.md,
# Ruby's table). The kernel reads its UTF-16 tree and must equal the reference.
require 'json'
require_relative 'support/helpers'

MAX_RETRIES = 3

module Billing
  include Comparable
  extend Forwardable

  RATE_TABLE = { basic: 1, pro: 2 }

  # Charges a card.
  class Charge < Base
    before_action :authenticate
    prepend Auditing

    def initialize(amount)
      @amount = amount
      log(MAX_RETRIES)
    end

    def call
      Gateway.new(@amount).submit
      Billing::Card.new.charge(RATE_TABLE)
      run(method(:finish))
    end

    # A def nested in a body whose name is a zero-width MISSING identifier:
    # walked as any node, its calls this method's.
    def nested_without_name
      def;(inner(1)
      end
      after_nested
    end

    private

    def finish
      cleanup )
      notify(1,,2)
    end

    protected :finish

    def audit
      Logger.log(self)
    end

    class << self
      def build(*args)
        new(*args)
      end
    end
  end

  def self.helper
    Charge.build.call
  end
end

# A bare call that is a zero-width MISSING identifier makes no call.
def missing_bare
,do B
end

class Report
  def total = items.sum(&:amount)
  def render; format(total); end
end

def after_errors(x)
  x.each do |item|
    process(item
  end
  finalize
end
